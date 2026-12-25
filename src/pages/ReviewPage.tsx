import { CheckCircle2 } from "lucide-react";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { describeFields, isOpen, reviewState, toReviewItems, type ReviewItem, type ReviewStatus } from "../api/reviewItems";
import { fetchWithAuth } from "../auth/client";
import type { StoredAnalysisRecord } from "../files/types";
import { loadWorkspaceRecords } from "../storage/workspaceRecords";

const labels: Record<ReviewStatus, string> = {
  pending: "Pending", needs_review: "Needs review", approved: "Approved", corrected: "Corrected", rejected: "Rejected",
};

export function ReviewPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [workspace, setWorkspace] = useState<Awaited<ReturnType<typeof loadWorkspaceRecords>>>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [filter, setFilter] = useState<"all" | "open" | "closed">("all");

  useEffect(() => {
    let mounted = true;
    void loadWorkspaceRecords().then((result) => { if (mounted) setWorkspace(result); });
    return () => { mounted = false; };
  }, []);

  const records = useMemo(() => {
    const all = workspace?.records ?? [];
    if (!id) return all;
    const selected = all.find((record) => record.id === id) ?? all.find((record) => record.id === `extract-${id}`);
    return selected ? [selected] : [];
  }, [workspace, id]);
  const items = useMemo(() => records.flatMap((record) =>
    toReviewItems(record).map((item) => ({ record, item }))), [records]);
  const open = items.filter(({ item }) => isOpen(item.status)).length;
  const visible = items.filter(({ item }) => filter === "all" || (filter === "open") === isOpen(item.status));
  const remote = workspace?.source === "remote";

  async function save(url: string, method: "POST" | "PATCH", body: object) {
    if (busy) return;
    setBusy(true);
    setFailure("");
    setMessage("");
    try {
      const response = await fetchWithAuth(url, {
        method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const payload = await response.json() as { error?: string; updatedRecords?: number };
      if (!response.ok) throw new Error(payload.error || "Could not save changes.");
      const current = await loadWorkspaceRecords();
      if (current.source !== "remote") throw new Error("Changes saved. Reload to see the latest review.");
      setWorkspace(current);
      setMessage(method === "PATCH" ? "Review saved." : `Normalized ${payload.updatedRecords} records.`);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Could not save changes.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="site-container workspace-page">
      <section className="page-heading">
        <span className="eyebrow">Review queue</span>
        <h1>{id ? records[0]?.experimentTitle || "Document review" : "Review extractions"}</h1>
        <p>Check the source before approving a value. Changes are recorded alongside the original extraction in each report.</p>
        {id && <Link to="/review">All documents</Link>}
      </section>
      {!workspace && <p role="status">Loading reviews…</p>}
      {workspace && !remote && <p>Local preview only. Sign in and open a saved analysis to review it.</p>}
      {workspace && id && !records.length && <p role="alert">Document unavailable.</p>}
      {records.length > 0 && (
        <section className="review-list">
          <div className="form-actions" aria-label="Review status">
            {(["all", "open", "closed"] as const).map((value) => (
              <button key={value} className={`button compact ${filter === value ? "primary" : "secondary"}`}
                aria-pressed={filter === value} onClick={() => setFilter(value)}>
                {value === "open" ? `Open (${open})` : value === "closed" ? `Reviewed (${items.length - open})` : `All (${items.length})`}
              </button>
            ))}
          </div>
          {!id && (
            <label>Open a document to normalize records
              <select className="button secondary compact" value="" onChange={(event) => {
                if (event.target.value) navigate(`/documents/${encodeURIComponent(event.target.value)}/review`);
              }}>
                <option value="">Choose a document</option>
                {records.map((record) => (
                  <option key={record.id} value={record.id}>{record.experimentTitle} · {new Date(record.date).toLocaleDateString()}</option>
                ))}
              </select>
            </label>
          )}
          {id && records.map((record) => {
            const state = reviewState(record.analysis);
            return (
              <div className="form-actions" key={record.id}>
                {remote && (
                  <button className="button secondary compact" disabled={busy} onClick={() =>
                    void save(`/api/documents/${encodeURIComponent(record.id)}/normalize`, "POST", { expectedRevision: state.review_version ?? 0 })}>
                    {state.normalized_records ? "Recalculate normalized records" : "Normalize records"}
                  </button>
                )}
                <Link className="button secondary compact" to={`/result/${record.id}`}>Source and reports</Link>
              </div>
            );
          })}
          {(busy || message) && <p role="status">{busy ? "Saving…" : message}</p>}
          {failure && <p role="alert" className="form-error">{failure}</p>}
          {visible.map(({ record, item }) => (
            <ReviewCard key={`${item.id}:${item.revision}:${item.updatedAt}`} item={item} record={record} remote={remote}
              busy={busy} save={save} />
          ))}
        </section>
      )}
      {workspace && !visible.length && (!id || records.length > 0) && (
        <section className="empty-state compact">
          <CheckCircle2 size={30} />
          <h2>No matching reviews.</h2>
          <p>Missing values and warnings appear here. Normalize a document to review individual data records.</p>
        </section>
      )}
    </div>
  );
}

interface CardProps {
  item: ReviewItem;
  record: StoredAnalysisRecord;
  remote: boolean;
  busy: boolean;
  save(url: string, method: "POST" | "PATCH", body: object): Promise<void>;
}

function ReviewCard({ item, record, remote, busy, save }: CardProps) {
  const [reason, setReason] = useState("");
  const severity = typeof item.extractedData.severity === "string" ? item.extractedData.severity : "";
  const fields = item.recordId && reviewState(record.analysis).normalized_records?.[item.recordId]?.rawData;
  const correction = typeof item.extractedData.correction === "string" ? item.extractedData.correction : "";
  function review(status: ReviewStatus, extractedData?: object) {
    void save(`/api/review-items/${encodeURIComponent(item.id)}`, "PATCH", {
      status, expectedRevision: item.revision, reason: reason.trim(), extractedData,
    });
  }
  function correct(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const data = fields ? Object.fromEntries(Object.keys(fields).map((key) => [key, form.get(key) || null]))
      : { ...item.extractedData, correction: String(form.get("correction")).trim() };
    review("corrected", data);
  }

  return (
    <article className="review-item">
      <div style={{ width: "100%", minWidth: 0, overflowWrap: "anywhere" }}>
        <div className="form-actions">
          <span className="severity-pill">{labels[item.status]}</span>
          {severity && <span className={`severity-pill ${severity}`}>{severity}</span>}
          <Link to={`/result/${record.id}`}>{record.experimentTitle}</Link>
        </div>
        <strong>{item.issueType.replaceAll("_", " ")}</strong>
        <p>{item.message}</p>
        {item.evidence?.quote && <p>Source · {item.evidence.quote}</p>}
        {item.normalizedFields && <p>Normalized · {describeFields(item.normalizedFields)}</p>}
        <small>{item.normalizedFields ? "Input · " : ""}{describeFields(item.extractedData)}</small>
        {remote && (
          <>
            <label>Review note (optional)
              <input maxLength={2000} value={reason} disabled={busy} onChange={(e) => setReason(e.target.value)} />
            </label>
            <div className="form-actions">
              <button className="button primary compact" disabled={busy || item.status === "approved"} onClick={() => review("approved")}>Approve</button>
              <button className="button danger compact" disabled={busy || item.status === "rejected"} onClick={() => review("rejected")}>Reject</button>
              {!isOpen(item.status) && <button className="button secondary compact" disabled={busy} onClick={() => review("needs_review")}>Reopen</button>}
              {item.recordId && <button className="button secondary compact" disabled={busy} onClick={() =>
                void save(`/api/records/${item.recordType}/${encodeURIComponent(item.recordId!)}/renormalize`, "POST", {
                  expectedRevision: reviewState(record.analysis).review_version ?? 0,
                })}>{fields ? "Recalculate" : "Normalize to edit values"}</button>}
            </div>
            {(!item.recordId || fields) && <details>
              <summary>Correct values</summary>
              <form onSubmit={correct} className="form-grid">
                {fields ? Object.entries(fields).map(([field, value]) => (
                  <label key={field}>{field.replace(/([a-z])([A-Z])/g, "$1 $2")}
                    <input name={field} maxLength={2000} defaultValue={value ?? ""} disabled={busy} />
                  </label>
                )) : (
                  <label>Correction<input required pattern=".*\S.*" name="correction" maxLength={2000} defaultValue={correction} disabled={busy} /></label>
                )}
                <button className="button primary compact" disabled={busy}>Save correction</button>
              </form>
            </details>}
          </>
        )}
        {item.history.length > 0 && (
          <details>
            <summary>History ({item.history.length})</summary>
            {item.history.slice().reverse().map((entry, index) => (
              <p key={index}>{new Date(entry.updatedAt).toLocaleString()} · {labels[entry.status]}
                {entry.extractedData ? ` · ${describeFields(entry.extractedData)}` : ""}
                {entry.reason ? ` · ${entry.reason}` : ""}</p>
            ))}
          </details>
        )}
      </div>
    </article>
  );
}
