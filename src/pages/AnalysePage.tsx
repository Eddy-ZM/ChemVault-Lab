import { AlertTriangle, CheckCircle2, Circle, Loader2, Play, RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ProgressTracker } from "../components/ProgressTracker";
import { UploadDropzone } from "../components/UploadDropzone";
import type { AnalysisStageStatus, AnalysisUserOptions, OutputLanguage, UploadIntent } from "../files/types";
import { runAnalysis } from "../services/analysisClient";
import { saveAnalysisToHistory } from "../storage/history";
import { visibleStageLabels } from "../analysis/stages";
import { useSession } from "../auth/session-state";
import { fetchWithAuth } from "../auth/client";
import { readFilesImport, withoutFileName } from "../files/filesImport";
import { AuthChoiceDialog } from "../components/AuthChoiceDialog";
import { trackProductEvent } from "../analytics/client";

const uploadIntents: UploadIntent[] = [
  "Auto detect",
  "Includes handout",
  "No handout",
];

const languages: OutputLanguage[] = ["English", "Chinese", "bilingual"];

const outputFormats = [
  {
    key: "generateExcel",
    title: "Generate Excel",
    description: "Best for lab reports, spreadsheet review, calculations, and structured tables.",
  },
  {
    key: "generateJson",
    title: "Generate JSON",
    description: "Best for API workflows, debugging, and keeping the full stable schema.",
  },
  {
    key: "generateMarkdown",
    title: "Generate Markdown summary",
    description: "Best for quick notes, readable summaries, and copying into report drafts.",
  },
  {
    key: "generateLatex",
    title: "Generate LaTeX",
    description: "Best for formal writeups that start from a .tex report draft.",
  },
] as const;

export function AnalysePage() {
  const { user, state } = useSession();
  const location = useLocation();
  const fileId = new URLSearchParams(location.search).get("filesFileId");
  const next = withoutFileName(location.pathname + location.search);

  if (state === "checking") return <p className="site-container page-heading" role="status">Checking session…</p>;
  if (!user) {
    return (
      <div className="analyse-page site-container">
        <section className="page-heading">
          <span className="eyebrow">ChemVault Lab</span>
          <h1>{fileId ? "Import from Files" : "Sign in to analyse records"}</h1>
          <p>{fileId
            ? "Use the account that has access to the file. You’ll return here to review it before analysis."
            : "Sign in to choose files, review your settings and start analysis."}</p>
          {fileId && <FilesReturn />}
        </section>
        <AuthChoiceDialog open mode="panel" next={next} onClose={() => undefined} />
      </div>
    );
  }

  return <AnalysisForm key={user.id || user.name} fileId={fileId} next={next} />;
}

function AnalysisForm({ fileId, next }: { fileId: string | null; next: string }) {
  const navigate = useNavigate();
  const [retry, setRetry] = useState(0);
  const [importError, setImportError] = useState("");
  const [attachment, setAttachment] = useState<{ id: string; file: File } | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const importingFile = !!fileId && attachment?.id !== fileId && !importError;
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [showAuthChoice, setShowAuthChoice] = useState(false);
  const [stages, setStages] = useState<AnalysisStageStatus[]>(visibleStageLabels);
  const [options, setOptions] = useState<AnalysisUserOptions>({
    uploadIntent: "Auto detect",
    experimentName: "",
    courseName: "",
    experimentDate: "",
    operatorName: "",
    outputLanguage: "English",
    generateExcel: true,
    generateJson: true,
    generateMarkdown: true,
    generateLatex: true,
  });

  useEffect(() => {
    if (!fileId) return;
    const request = new AbortController();
    setImportError("");
    trackProductEvent("files_import_started", { source: "files" });
    void fetchWithAuth(`/api/import/files/${encodeURIComponent(fileId)}`, {
      signal: request.signal,
      referrerPolicy: "no-referrer",
      cache: "no-store",
    })
      .then(async (response) => {
        if (request.signal.aborted) return;
        if (response.status === 401) setShowAuthChoice(true);
        const file = await readFilesImport(response);
        if (request.signal.aborted) return;
        setAttachment({ id: fileId, file });
        setFiles((current) => [file, ...current]);
        trackProductEvent("files_import_completed", { source: "files", mimeType: file.type || "unknown" });
      })
      .catch((caught) => {
        if (request.signal.aborted) return;
        trackProductEvent("files_import_failed", { source: "files" });
        setImportError(caught instanceof Error && !(caught instanceof TypeError)
          ? caught.message : "Unable to reach Files. Check your connection and retry.");
      });
    return () => request.abort();
  }, [fileId, retry]);

  function updateSelection(selected: File[]) {
    setFiles(selected);
    if (selected.length) setError("");
    if (attachment && !selected.includes(attachment.file)) {
      setAttachment(null);
      navigate("/analyse", { replace: true });
    }
  }

  async function submit() {
    if (files.length === 0) {
      setError("Upload at least one file before starting analysis.");
      return;
    }
    setRunning(true);
    setError("");
    setShowAuthChoice(false);
    setStages(visibleStageLabels.map((stage, index) => ({ ...stage, status: index === 0 ? "running" : "pending" })));
    const sourceFileId = attachment && files.includes(attachment.file) ? attachment.id : undefined;
    trackProductEvent("analysis_started", {
      fileCount: files.length,
      source: sourceFileId ? "files" : "direct",
    });

    try {
      const result = await runAnalysis(files, { ...options, sourceFileId });
      setStages(result.stages);
      saveAnalysisToHistory(result, result.remote);
      navigate(`/result/${result.id}`);
    } catch (caught) {
      trackProductEvent("analysis_failed", { fileCount: files.length });
      setError(caught instanceof Error ? caught.message : "Analysis failed.");
      setStages((current) => current.map((stage) => (stage.status === "running" ? { ...stage, status: "error" } : stage)));
    } finally {
      setRunning(false);
    }
  }

  return (
    <div className="analyse-page site-container">
      {running && <AnalysisLoadingOverlay stages={stages} fileCount={files.length} />}

      <section className="page-heading">
        <span className="eyebrow">ChemVault Lab</span>
        <h1>{fileId ? "Review files for analysis" : "Analyse lab records"}</h1>
        <p>Choose notebooks, handouts or raw data. Check uncertain values in the results.</p>
      </section>

      <div className="analysis-layout">
        <form className="analysis-form" onSubmit={(event) => event.preventDefault()}>
          {fileId && (
            <div className="files-import-status">
              {importingFile && <p role="status">Importing your document from Files…</p>}
              {importError && <p role="alert" className="form-error">{importError}</p>}
              {attachment && <p role="status">Imported from Files. Review your selection before starting analysis.</p>}
              <div className="form-actions">
                {importError && (
                  <button type="button" className="button secondary" disabled={running}
                    onClick={() => {
                      setImportError("");
                      setShowAuthChoice(false);
                      setRetry((current) => current + 1);
                    }}>Retry import</button>
                )}
                <FilesReturn />
              </div>
              {showAuthChoice && (
                <AuthChoiceDialog open mode="panel" next={next} onClose={() => setShowAuthChoice(false)} />
              )}
            </div>
          )}
          <UploadDropzone files={files} onFilesChange={updateSelection} />

          <fieldset>
            <legend>Handout handling</legend>
            <div className="segmented-row">
              {uploadIntents.map((intent) => (
                <button
                  className={options.uploadIntent === intent ? "is-selected" : ""}
                  type="button"
                  key={intent}
                  onClick={() => setOptions((current) => ({ ...current, uploadIntent: intent }))}
                >
                  {intent}
                </button>
              ))}
            </div>
          </fieldset>

          <div className="form-grid">
            <label>
              Experiment name
              <input
                value={options.experimentName}
                onChange={(event) => setOptions((current) => ({ ...current, experimentName: event.target.value }))}
                placeholder="e.g. Aspirin synthesis"
              />
            </label>
            <label>
              Course name
              <input
                value={options.courseName}
                onChange={(event) => setOptions((current) => ({ ...current, courseName: event.target.value }))}
                placeholder="Organic Chemistry Lab"
              />
            </label>
            <label>
              Experiment date
              <input
                type="text"
                inputMode="numeric"
                pattern="\d{4}-\d{2}-\d{2}"
                value={options.experimentDate}
                onChange={(event) => setOptions((current) => ({ ...current, experimentDate: event.target.value }))}
                placeholder="YYYY-MM-DD"
              />
            </label>
            <label>
              Student/operator name
              <input
                value={options.operatorName}
                onChange={(event) => setOptions((current) => ({ ...current, operatorName: event.target.value }))}
                placeholder="Name"
              />
            </label>
          </div>

          <fieldset>
            <legend>Output language</legend>
            <div className="segmented-row">
              {languages.map((language) => (
                <button
                  className={options.outputLanguage === language ? "is-selected" : ""}
                  type="button"
                  key={language}
                  onClick={() => setOptions((current) => ({ ...current, outputLanguage: language }))}
                >
                  {language}
                </button>
              ))}
            </div>
          </fieldset>

          <fieldset>
            <legend>Outputs</legend>
            <div className="toggle-grid">
              {outputFormats.map((format) => (
                <label className="output-option" key={format.key}>
                  <input
                    type="checkbox"
                    checked={options[format.key]}
                    onChange={(event) =>
                      setOptions((current) => ({ ...current, [format.key]: event.target.checked }))
                    }
                  />
                  <span>
                    <strong>{format.title}</strong>
                    <small>{format.description}</small>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>

          {error && <p className="form-error" role="alert">{error}</p>}

          <div className="form-actions">
            <button className="button primary" type="button" onClick={() => void submit()} disabled={running || importingFile}>
              <Play size={17} />
              {running ? "Analyzing" : "Start analysis"}
            </button>
            <button
              className="button secondary"
              type="button"
              onClick={() => {
                updateSelection([]);
                if (fileId && !attachment) navigate("/analyse", { replace: true });
                setImportError("");
                setError("");
                setShowAuthChoice(false);
                setStages(visibleStageLabels);
              }}
              disabled={running || importingFile}
            >
              <RotateCcw size={17} />
              Reset
            </button>
          </div>
        </form>

        <ProgressTracker stages={stages} />
      </div>
    </div>
  );
}

function FilesReturn() {
  return (
    <a className="files-return" href="https://file.chemvault.science/files/" data-cv-link="files" data-cv-path="/files/"
      target="_blank" rel="noopener noreferrer">
      Back to Files (new tab)
    </a>
  );
}

function AnalysisLoadingOverlay({ stages, fileCount }: { stages: AnalysisStageStatus[]; fileCount: number }) {
  const activeStage =
    stages.find((stage) => stage.status === "running") ||
    stages.find((stage) => stage.status === "pending") ||
    stages[stages.length - 1];

  return (
    <div className="analysis-loading-overlay" role="status" aria-live="polite" aria-label="Analysis in progress">
      <section className="analysis-loading-card" aria-busy="true">
        <div className="analysis-loading-hero">
          <span className="analysis-loading-spinner">
            <Loader2 size={30} />
          </span>
          <div>
            <span className="eyebrow">ChemVault Lab is working</span>
            <h2>Analyzing uploaded lab records.</h2>
            <p>
              Processing {fileCount} file{fileCount === 1 ? "" : "s"}. Keep this window open while Lab extracts text,
              detects the experiment, and prepares the export files.
            </p>
          </div>
        </div>

        <div className="analysis-loading-current">
          <span>Current stage</span>
          <strong>{activeStage?.label || "Preparing analysis"}</strong>
          <small>{activeStage?.detail || activeStage?.status || "running"}</small>
        </div>

        <div className="progress-list analysis-loading-progress">
          {stages.map((stage) => (
            <div className={`progress-step ${stage.status}`} key={stage.key}>
              {loadingStatusIcon(stage.status)}
              <div>
                <strong>{stage.label}</strong>
                <span>{stage.detail || stage.status}</span>
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

function loadingStatusIcon(status: AnalysisStageStatus["status"]) {
  if (status === "complete") return <CheckCircle2 size={18} />;
  if (status === "running") return <Loader2 size={18} className="spin" />;
  if (status === "warning" || status === "error") return <AlertTriangle size={18} />;
  return <Circle size={18} />;
}
