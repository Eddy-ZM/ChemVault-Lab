import { Download, FileSpreadsheet } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { fetchWithAuth, getStoredUser } from "../auth/client";
import { downloadAnalysisArtifact, downloadRemoteArtifact } from "../export/download";
import type { ArtifactFormat, StoredAnalysisRecord } from "../files/types";
import { useProjects } from "../hooks/useProjects";
import { loadWorkspaceRecords } from "../storage/workspaceRecords";

export function ExportsPage() {
  const [records, setRecords] = useState<StoredAnalysisRecord[]>([]);

  useEffect(() => {
    void loadWorkspaceRecords().then((result) => setRecords(result.records));
  }, []);

  return (
    <div className="site-container workspace-page">
      <section className="page-heading">
        <span className="eyebrow">Exports</span>
        <h1>Download project data and lab reports</h1>
        <p>Choose approved project records or download the full results of a single analysis.</p>
      </section>

      {getStoredUser() && <ProjectExports />}
      <h2>Individual analyses</h2>
      {records.length === 0 ? (
        <section className="empty-state compact">
          <FileSpreadsheet size={28} />
          <h2>No exports yet.</h2>
          <Link className="button primary" to="/analyse">
            Create analysis
          </Link>
        </section>
      ) : (
        <section className="export-grid">
          {records.map((record) => (
            <article className="export-card" key={record.id}>
              <div>
                <strong>{record.experimentTitle}</strong>
                <p>{record.excelFilename}</p>
              </div>
              <div className="inline-actions">
                <ExportButton record={record} format="xlsx" label="XLSX" />
                <ExportButton record={record} format="json" label="JSON" />
                <ExportButton record={record} format="markdown" label="MD" />
                <ExportButton record={record} format="latex" label="TEX" />
              </div>
            </article>
          ))}
        </section>
      )}
    </div>
  );
}

function ProjectExports() {
  const { projects, error: loadError } = useProjects();
  const [selection, setSelection] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const projectId = selection || projects[0]?.id;

  async function download(exportFormat: string) {
    setBusy(exportFormat);
    setError("");
    try {
      const response = await fetchWithAuth("/api/exports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId, exportFormat }),
      });
      const data = await response.json() as { downloadUrl?: string; error?: string };
      if (!response.ok || !data.downloadUrl?.startsWith("/api/exports/download?")) {
        throw new Error(data.error || "Project export unavailable.");
      }
      await downloadRemoteArtifact(data.downloadUrl, "chemvault-approved." + exportFormat);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to download the project.");
    } finally {
      setBusy("");
    }
  }

  return (
    <section className="data-section">
      <h2>Approved project records</h2>
      <p>Each download includes chemicals, reactions and measurements approved at download time. <Link to="/review">Review records</Link></p>
      <div className="inline-actions">
        <label>Project{" "}
          <select disabled={Boolean(busy) || !projects.length} value={projectId || ""} onChange={(e) => setSelection(e.target.value)}>
            {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select>
        </label>
        {["xlsx", "csv", "json"].map((format) => (
          <button key={format} type="button" disabled={!projectId || Boolean(busy)} onClick={() => void download(format)}>
            <Download size={14} />{busy === format ? "Preparing…" : format.toUpperCase()}
          </button>
        ))}
      </div>
      {(error || loadError) && <p role="alert">{error || loadError}</p>}
    </section>
  );
}

function ExportButton({ record, format, label }: { record: StoredAnalysisRecord; format: ArtifactFormat; label: string }) {
  return (
    <button
      type="button"
      onClick={() => {
        const remoteUrl = record.remoteDownloads?.[format];
        if (remoteUrl) {
          const filename = record.excelFilename.replace(/\.xlsx$/, format === "xlsx" ? ".xlsx" : format === "json" ? ".json" : format === "markdown" ? ".md" : ".tex");
          void downloadRemoteArtifact(remoteUrl, filename);
          return;
        }
        void downloadAnalysisArtifact(record.analysis, format);
      }}
    >
      <Download size={14} />
      {label}
    </button>
  );
}
