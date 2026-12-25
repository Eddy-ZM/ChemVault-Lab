import { useEffect, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { fetchWithAuth, getStoredToken, startUserSystemLogin } from "../auth/client";
import { acceptedInputTypes } from "../files/fileTypes";
import { useProjects } from "../hooks/useProjects";
import type { BatchDetail, PersistedBatchJob } from "../storage/batchJobs";
import "./batch.css";

interface DocumentChoice { id: string; projectId: string; originalFilename: string | null; filename: string }

class MinuteLimit extends Error {
  seconds: number;
  constructor(seconds: number) {
    super(`Rate limit reached. Try again in ${seconds} seconds.`);
    this.seconds = seconds;
  }
}

async function api<T>(path: string, body?: FormData | object): Promise<T> {
  const headers = new Headers();
  if (body && !(body instanceof FormData)) headers.set("Content-Type", "application/json");
  const response = await fetchWithAuth(`/api/${path}`, {
    method: body ? "POST" : "GET", headers,
    body: body instanceof FormData ? body : JSON.stringify(body),
  });
  const data = await response.json().catch(() => null) as (T & { error?: string; code?: string }) | null;
  if (response.status === 429 && data?.code === "ANALYSIS_RATE_LIMITED") {
    const seconds = Number(response.headers.get("Retry-After"));
    if (Number.isInteger(seconds) && seconds >= 1 && seconds <= 60) throw new MinuteLimit(seconds);
  }
  if (response.status === 429 && data?.code === "ANALYSIS_DAILY_QUOTA_EXCEEDED") {
    throw new Error("Daily analysis limit reached. Try again after midnight UK time.");
  }
  if (!response.ok || !data) throw new Error(data?.error || "Batch service unavailable. Try again.");
  return data;
}

export function BatchInfo() {
  const { id } = useParams();
  const [token, setToken] = useState(getStoredToken);
  const [error, setError] = useState("");
  useEffect(() => {
    const changed = () => setToken(getStoredToken());
    window.addEventListener("chemvault-lab-auth-change", changed);
    return () => window.removeEventListener("chemvault-lab-auth-change", changed);
  }, []);
  return (
    <div className="site-container workspace-page batch-page">
      <div className="page-heading">
        <span className="eyebrow">Batch analysis</span>
        <h1>{id ? "Batch progress" : "Analyse documents separately"}</h1>
        {id ? <Link to="/batch">Back to batches</Link> : (
          <p>Each file gets its own result and counts towards your analysis allowance. To combine files from one experiment, <Link to="/analyse">use Analyse</Link>.</p>
        )}
      </div>
      {!token ? (
        <section className="data-section">
          <p>Sign in to upload files and view your saved batches.</p>
          <button className="button primary" onClick={() => void startUserSystemLogin().catch((err) => setError(err.message))}>Sign in</button>
          {error && <p role="alert">{error}</p>}
        </section>
      ) : id ? <BatchProgress key={id} id={id} /> : <BatchStart />}
    </div>
  );
}

function BatchStart() {
  const navigate = useNavigate();
  const { projects, error: projectError } = useProjects();
  const [selectedProject, setProject] = useState("");
  const project = selectedProject || projects[0]?.id || "";
  const [documents, setDocuments] = useState<DocumentChoice[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [mode, setMode] = useState("upload");
  const [history, setHistory] = useState<PersistedBatchJob[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const choices = documents.filter((doc) => doc.projectId === project);

  useEffect(() => {
    void api<PersistedBatchJob[]>("batch/jobs").then(setHistory).catch((err) => setError(err.message));
  }, []);

  useEffect(() => {
    if (mode !== "selected_documents") return;
    void api<DocumentChoice[]>("documents").then(setDocuments).catch((err) => setError(err.message));
  }, [mode]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const upload = mode === "upload";
      const data = upload ? new FormData(event.currentTarget) : { mode, projectId: project, documentIds: selected };
      const result = await api<{ batchJobId: string }>(upload ? "documents/batch-upload" : "batch/extract-ai", data);
      navigate(`/batch/${encodeURIComponent(result.batchJobId)}`, { state: { runBatch: true } });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not queue the batch.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <form className="analysis-form" onSubmit={submit}>
        <div className="batch-controls">
          <label>Project
            <select name="projectId" value={project} onChange={(e) => { setProject(e.target.value); setSelected([]); }} required>
              {projects.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
            </select>
          </label>
          <label>Source
            <select value={mode} onChange={(e) => setMode(e.target.value)}>
              <option value="upload">Upload new files</option>
              <option value="selected_documents">Reanalyse saved documents</option>
              <option value="all_unprocessed">All unprocessed documents in project</option>
            </select>
          </label>
        </div>
        {mode === "upload" ? (
          <label className="upload-zone">
            <strong>Choose up to 12 files</strong>
            <input type="file" name="files" multiple required accept={acceptedInputTypes} />
            <small>20 MB per file · 50 MB total</small>
          </label>
        ) : (
          <>
            <p>Lab will read the original files and save new results. Earlier results will be preserved.</p>
            {mode === "selected_documents" && (
              <div className="batch-choices">
                {choices.length === 0 && <p>No recent documents in this project.</p>}
                {choices.map((doc) => (
                  <label key={doc.id}>
                    <input type="checkbox" checked={selected.includes(doc.id)} onChange={(e) => setSelected(
                      e.target.checked ? [...selected, doc.id] : selected.filter((value) => value !== doc.id),
                    )} />
                    {doc.originalFilename || doc.filename || doc.id}
                  </label>
                ))}
              </div>
            )}
          </>
        )}
        {(error || projectError) && <p role="alert">{error || projectError}</p>}
        <button className="button primary" disabled={busy || !project || (mode === "selected_documents" && !selected.length)}>
          {busy ? "Queuing…" : "Start batch"}
        </button>
      </form>
      <section className="data-section">
        <h2>Recent batches</h2>
        {!history.length && <p>No previous batches.</p>}
        {history.map((job) => (
          <Link className="batch-row" key={job.id} to={`/batch/${encodeURIComponent(job.id)}`}>
            <span>{new Date(job.createdAt).toLocaleString()} · {job.type === "upload_parse" ? "Upload" : "Reanalysis"}</span>
            <span>{job.completedItems}/{job.totalItems} completed · {job.status}</span>
          </Link>
        ))}
      </section>
    </>
  );
}

function BatchProgress({ id }: { id: string }) {
  const location = useLocation();
  const [job, setJob] = useState<BatchDetail>();
  const [running, setRunning] = useState(Boolean(location.state?.runBatch));
  const [busy, setBusy] = useState(false);
  const [pause, setPause] = useState("");
  const [error, setError] = useState("");
  const path = `batch/jobs/${encodeURIComponent(id)}`;
  const pending = job?.status === "queued" || job?.status === "running";

  useEffect(() => {
    if (busy) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll(process: boolean) {
      try {
        const next = await (process ? api<BatchDetail>(`${path}/process`, {}) : api<BatchDetail>(path));
        if (stopped) return;
        setJob(next);
        if (next.status === "queued" || next.status === "running") {
          const inFlight = next.items.some((item) => item.status === "running");
          if (next.items.length && (running || inFlight)) {
            timer = setTimeout(() => void poll(running), running && !inFlight ? 100 : 2500);
          }
        } else {
          setRunning(false);
        }
      } catch (err) {
        if (stopped) return;
        if (process && err instanceof MinuteLimit) {
          setPause(`The batch will resume automatically in ${err.seconds} seconds. Keep this page open.`);
          timer = setTimeout(() => {
            setPause("");
            void poll(true);
          }, err.seconds * 1000);
          return;
        }
        setRunning(false);
        setError(err instanceof Error ? err.message : "Unable to update the batch.");
      }
    }
    void poll(false);
    return () => { stopped = true; clearTimeout(timer); };
  }, [busy, path, running]);

  async function action(command: "cancel" | "retry-failed", itemId?: string) {
    setBusy(true);
    setPause("");
    setError("");
    try {
      const next = await api<BatchDetail>(`${path}/${command}`, { itemId });
      setJob(next);
      setRunning(command !== "cancel");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update the batch.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="data-section">
      {error && <p role="alert">{error}</p>}
      {!job && !error && <p>Loading batch…</p>}
      {job && (
        <>
          <h2 aria-live="polite">{job.status} · {job.completedItems}/{job.totalItems} completed · {job.failedItems} failed</h2>
          <progress value={job.progress} max={1} aria-label="Batch progress" />
          {pause ? <p role="status">{pause}</p> :
            pending && running && job.items.length > 0 && <p>Keep this page open while files are processed. You can return here to resume an interrupted batch.</p>}
          {!job.items.length && <p>Only summary information was saved for this historical batch.</p>}
          <div className="batch-controls">
            {pending && !running && job.items.length > 0 && <button className="button primary" disabled={busy} onClick={() => { setError(""); setRunning(true); }}>Resume</button>}
            {pending && <button className="button danger" disabled={busy} onClick={() => void action("cancel")}>Cancel remaining work</button>}
            {job.status === "failed" && job.items.length > 0 && <button className="button primary" disabled={busy} onClick={() => void action("retry-failed")}>Retry failed items</button>}
          </div>
          {job.items.map((item) => (
            <div className="batch-row" key={item.id}>
              <div><strong>{item.fileName}</strong>{item.error && <p>{item.error}</p>}</div>
              <span>{item.status}</span>
              {item.resultId && <Link to={`/result/${encodeURIComponent(item.resultId)}`}>View result</Link>}
              {item.status === "failed" && job.status === "failed" && <button className="button compact" disabled={busy} onClick={() => void action("retry-failed", item.id)}>Retry file</button>}
            </div>
          ))}
        </>
      )}
    </section>
  );
}
