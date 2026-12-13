import { ArrowRight, ClipboardList, FileSpreadsheet, FlaskConical, UploadCloud } from "lucide-react";
import type { ReactNode } from "react";
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useSession } from "../auth/session-state";
import { AuthChoiceDialog } from "../components/AuthChoiceDialog";

export function HomePage() {
  const navigate = useNavigate();
  const { user, state } = useSession();
  const [showAuthChoice, setShowAuthChoice] = useState(false);

  function startFromHome() {
    if (user) {
      navigate("/analyse");
      return;
    }
    setShowAuthChoice(true);
  }

  return (
    <div className="home-page">
      <section className="hero-section">
        <div className="site-container hero-content">
          <div className="hero-copy">
            <span className="eyebrow">ChemVault Lab</span>
            <h1>Turn lab notes into a workbook</h1>
            <p>
              Sign in, then upload notebooks, handouts, and raw data. ChemVault Lab detects the experiment and builds a
              structured workbook for lab reports.
            </p>
            <div className="hero-actions">
              <button className="button primary" type="button" disabled={state === "checking"} onClick={startFromHome}>
                {user ? "Analyse lab data" : state === "checking" ? "Checking session…" : "Sign in to analyse lab data"}
                <ArrowRight size={18} />
              </button>
              <Link className="button secondary hero-secondary" to="/dashboard">
                Open dashboard
              </Link>
            </div>
          </div>
          <div className="sheet-preview" aria-label="Excel output sheets">
            <h2>Workbook sections</h2>
            {[
              "Experiment Summary",
              "Reaction Table",
              "Procedure Timeline",
              "Raw Data",
              "Calculations",
              "Observations",
              "Issues and Missing Data",
            ].map((sheet) => (
              <span key={sheet}>{sheet}</span>
            ))}
          </div>
        </div>
      </section>
      <section className="site-container workflow-grid" aria-label="Extraction workflow">
        <WorkflowCard icon={<UploadCloud />} title="Upload files" body="Sign in to select notebook photos, handouts or instrument data." />
        <WorkflowCard icon={<ClipboardList />} title="Check context" body="Check the experiment type, detected tables and units." />
        <WorkflowCard icon={<FlaskConical />} title="Review results" body="Compare quantities and observations with the originals. Review any missing values." />
        <WorkflowCard icon={<FileSpreadsheet />} title="Export files" body="Download the reviewed data as XLSX, JSON, Markdown or LaTeX." />
      </section>
      <section className="site-container support-strip">
        <strong>Supported files</strong>
        <span>PDF</span>
        <span>DOCX</span>
        <span>XLSX</span>
        <span>CSV</span>
        <span>PNG</span>
        <span>JPG</span>
        <span>JPEG</span>
        <span>WEBP</span>
        <span>TXT</span>
        <span>ASC</span>
        <span>JDX</span>
        <span>DX</span>
      </section>

      <AuthChoiceDialog
        open={showAuthChoice}
        onClose={() => setShowAuthChoice(false)}
        next="/analyse"
      />
    </div>
  );
}

function WorkflowCard({ icon, title, body }: { icon: ReactNode; title: string; body: string }) {
  return (
    <article className="workflow-card">
      <span>{icon}</span>
      <h2>{title}</h2>
      <p>{body}</p>
    </article>
  );
}
