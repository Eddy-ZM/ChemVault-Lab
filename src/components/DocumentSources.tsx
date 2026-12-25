import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { fetchWithAuth } from "../auth/client";
import { downloadRemoteArtifact } from "../export/download";
import type { StoredAnalysisRecord } from "../files/types";

type Block = { id: string; section: string; text: string };
export function DocumentSources({ record }: { record: StoredAnalysisRecord }) {
  const [blocks, setBlocks] = useState<Block[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();
  if (!record.sources?.length) return null;
  const base = "/api/documents/" + encodeURIComponent(record.id);
  async function load(action: "blocks" | "extract-ai") {
    setError("");
    setBusy(true);
    try {
      const response = await fetchWithAuth(base + "/" + action, { method: action === "blocks" ? "GET" : "POST" });
      if (!response.ok) throw new Error("Unable to access the original document.");
      if (action === "blocks") setBlocks((await response.json()) as Block[]);
      else {
        const { batchJobId } = (await response.json()) as { batchJobId: string };
        navigate("/batch/" + batchJobId);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="export-card">
      <h2>Source documents</h2>
      {record.sources.map((file, index) => (
        <div key={index}>
          <button
            className="table-action"
            type="button"
            onClick={() =>
              void downloadRemoteArtifact(base + "/sources/" + index, file.name).catch(() =>
                setError("Source file unavailable."),
              )
            }
          >
            {file.name} · {file.size.toLocaleString()} bytes
          </button>
        </div>
      ))}
      <div className="hero-actions">
        <button
          className="button secondary"
          type="button"
          disabled={busy}
          onClick={() => (blocks.length ? setBlocks([]) : void load("blocks"))}
        >
          {blocks.length ? "Hide text" : "Show extracted text"}
        </button>
        <button className="button secondary" type="button" disabled={busy} onClick={() => void load("extract-ai")}>
          Reanalyse as a new document
        </button>
      </div>
      <small>Reanalysis uses your analysis quota and preserves this result.</small>
      {error && <p role="alert">{error}</p>}
      {blocks.map((block) => (
        <details key={block.id} open={blocks.length === 1}>
          <summary>{block.section || "Source text"}</summary>
          <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{block.text}</p>
        </details>
      ))}
    </section>
  );
}
