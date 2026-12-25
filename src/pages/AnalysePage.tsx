import { useProjects } from "../hooks/useProjects";
import { Loader2, Play, RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ProgressTracker } from "../components/ProgressTracker";
import { UploadDropzone } from "../components/UploadDropzone";
import type { AnalysisStageStatus, AnalysisUserOptions, OutputLanguage, UploadIntent } from "../files/types";
import { dailyLimitMessage, imageLimitMessage, runAnalysis, SignInRequired } from "../services/analysisClient";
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
          <p>Each registered account gets 10 analyses per day. Files submitted together count as one analysis. The limit resets at midnight UK time.</p>
          {fileId && <FilesReturn />}
        </section>
        <AuthChoiceDialog open mode="panel" next={next} onClose={() => undefined} />
      </div>
    );
  }

  return <AnalysisForm key={user.id || user.name} fileId={fileId} next={next} />;
}

type DailyQuota = { limit: number; remaining: number; resetAt: string };

function useDailyQuota(running: boolean) {
  const [quota, setQuota] = useState<DailyQuota | null>(null);
  useEffect(() => {
    if (running) return;
    const controller = new AbortController();
    let reset: number | undefined;
    async function refresh() {
      try {
        const response = await fetchWithAuth("/api/analysis-quota", {
          signal: controller.signal,
          cache: "no-store",
          referrerPolicy: "no-referrer",
        });
        if (!response.ok) throw new Error();
        const { quota: value } = await response.json() as { quota: DailyQuota };
        const delay = Date.parse(value.resetAt) - Date.now();
        if (value.limit !== 10 || !Number.isInteger(value.remaining) || value.remaining < 0 ||
            value.remaining > value.limit || !(delay > 0 && delay <= 26 * 60 * 60 * 1000)) throw new Error();
        if (controller.signal.aborted) return;
        setQuota(value);
        reset = window.setTimeout(refresh, delay + 1000);
      } catch {
        // The server still enforces the limit if the counter is unavailable.
        if (!controller.signal.aborted) setQuota(null);
      }
    }
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(reset);
    };
  }, [running]);
  return quota;
}

function AnalysisForm({ fileId, next }: { fileId: string | null; next: string }) {
  const navigate = useNavigate();
  const {projects} = useProjects();
  const projectId = new URLSearchParams(useLocation().search).get("projectId") || "";
  const [retry, setRetry] = useState(0);
  const [importError, setImportError] = useState("");
  const [attachment, setAttachment] = useState<{ id: string; file: File } | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const importingFile = !!fileId && attachment?.id !== fileId && !importError;
  const [running, setRunning] = useState(false);
  const quota = useDailyQuota(running);
  const exhausted = quota?.remaining === 0;
  const [error, setError] = useState("");
  const [showAuthChoice, setShowAuthChoice] = useState(false);
  const [stages, setStages] = useState<AnalysisStageStatus[]>(visibleStageLabels);
  const [options, setOptions] = useState<AnalysisUserOptions>({
    projectId,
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
    if (quota && !exhausted) {
      setError((current) => current === dailyLimitMessage ? "" : current);
    }
  }, [quota, exhausted]);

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
    if (running || exhausted) return;
    if (files.length === 0) {
      setError("Upload at least one file before starting analysis.");
      return;
    }
    const images = files.filter((file) => /\.(png|jpe?g|webp)$/i.test(file.name) || /^image\//i.test(file.type));
    if (images.length > 1 || images.some((image) => image.size > 6 * 1024 * 1024)) {
      setError(imageLimitMessage);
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
      if (caught instanceof SignInRequired) setShowAuthChoice(true);
      setError(caught instanceof Error ? caught.message : "Analysis failed.");
      setStages((current) => current.map((stage) => (stage.status === "running" ? { ...stage, status: "error" } : stage)));
    } finally {
      setRunning(false);
    }
  }

  return (
    <div className="analyse-page site-container">
      {running && <AnalysisLoadingOverlay fileCount={files.length} />}

      <section className="page-heading">
        <span className="eyebrow">ChemVault Lab</span>
        <h1>{fileId ? "Review files for analysis" : "Analyse lab records"}</h1>
        <p>Lab uses a self-hosted AI model in the UK. Check uncertain values against your original records.</p>
        <p className="analysis-quota" role="status">
          <strong>{quota ? `${quota.remaining} of ${quota.limit} analyses left today` : "10 analyses per account per day"}</strong>
          <span>Files submitted together count as one analysis. Resets at midnight UK time.</span>
        </p>
      </section>

      <div className="analysis-layout" inert={running}>
        <form className="analysis-form" onSubmit={(event) => event.preventDefault()}>
          {projects.length > 0 && <label>Project
            <select value={options.projectId || projects[0].id} onChange={event => setOptions({...options,projectId:event.target.value})}>
              {projects.map(project=><option key={project.id} value={project.id}>{project.name}</option>)}
            </select>
          </label>}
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

          {(exhausted || error) && <p className="form-error" role="alert">
            {exhausted ? dailyLimitMessage : error}
          </p>}
          {showAuthChoice && (
            <AuthChoiceDialog open mode="panel" next={next} onClose={() => setShowAuthChoice(false)} />
          )}

          <div className="form-actions">
            <button className="button primary" type="button" onClick={() => void submit()} disabled={running || importingFile || exhausted}>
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

function AnalysisLoadingOverlay({ fileCount }: { fileCount: number }) {
  const [started] = useState(Date.now);
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const clock = window.setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(clock);
  }, [started]);

  return (
    <div className="analysis-loading-overlay" role="status" aria-live="polite" aria-label="Analysis in progress">
      <section className="analysis-loading-card" aria-busy="true">
        <div className="analysis-loading-hero">
          <span className="analysis-loading-spinner">
            <Loader2 size={30} />
          </span>
          <div>
            <span className="eyebrow">ChemVault Lab · UK server</span>
            <h2>Analysing {fileCount} file{fileCount === 1 ? "" : "s"}</h2>
            <p>
              Keep this page open while Lab extracts the data and prepares your results.
              This can take a few minutes. You only need to submit once.
            </p>
          </div>
        </div>

        <div className="analysis-loading-current" role="timer" aria-live="off">
          <span>Elapsed time</span>
          <strong>{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</strong>
        </div>
      </section>
    </div>
  );
}
