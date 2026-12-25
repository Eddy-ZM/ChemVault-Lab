import { BarChart3 } from "lucide-react";
import { useEffect, useState } from "react";
import type { MonthlyUsage } from "../api/labUsage";
import { isOpen, toReviewItems } from "../api/reviewItems";
import { fetchWithAuth, getStoredUser } from "../auth/client";
import { listAnalysisHistory } from "../storage/history";

export function UsagePage() {
  const [user] = useState(getStoredUser);
  const [usage, setUsage] = useState<MonthlyUsage>();
  const [error, setError] = useState("");

  useEffect(() => {
    if (!user) return;
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetchWithAuth("/api/usage/current-month", { signal: controller.signal });
        if (response.status === 401) {
          setError("Sign in again to see your workspace usage.");
          return;
        }
        if (!response.ok) throw new Error();
        const data = await response.json() as MonthlyUsage;
        if (!data.analysisQuota || !data.monthStart) throw new Error();
        if (!controller.signal.aborted) setUsage(data);
      } catch {
        if (!controller.signal.aborted) setError("Usage is unavailable. Please try again later.");
      }
    }
    void load();
    return () => controller.abort();
  }, [user]);

  return (
    <div className="site-container workspace-page">
      <section className="page-heading">
        <span className="eyebrow">Usage</span>
        <h1>{user ? "Workspace activity" : "Browser history"}</h1>
        <p>{user
          ? "Saved analyses created this month across your projects. Dates use UTC."
          : "These totals cover records saved in this browser. Sign in for your workspace usage and limits."}</p>
      </section>
      {!user ? <LocalActivity /> : error ? <p role="alert">{error}</p>
        : usage ? <AccountActivity usage={usage} /> : <p role="status">Loading usage…</p>}
    </div>
  );
}

function AccountActivity({ usage }: { usage: MonthlyUsage }) {
  const quota = usage.analysisQuota;
  const reset = new Date(quota.resetsAt).toLocaleDateString("en-GB", { timeZone: "Europe/London", day: "numeric", month: "long" });
  return (
    <>
      <section className="metrics-grid">
        <Metric label="Saved analyses" value={usage.documentsUsed} />
        <Metric label="Source files" value={usage.filesUsed} />
        <Metric label="Source file size" value={formatSize(usage.sourceBytes)} />
        <Metric label="Active projects" value={usage.projectsUsed} />
      </section>
      <section className="data-section">
        <h2><BarChart3 size={20} /> Analysis limits</h2>
        <p><strong>{quota.remaining} of {quota.perDay}</strong> requests left today. Your allowance resets at midnight UK time on {reset}.</p>
        <p>The current limit is {quota.perMinute} requests per minute.
          {quota.plan ? " Your active analysis plan is " + quota.plan + "." :
            " Lab is applying the default limits while billing information is unavailable."}</p>
        <p>One analysis request can include several files. Failed requests can also count toward the daily limit.</p>
      </section>
    </>
  );
}

function LocalActivity() {
  const records = listAnalysisHistory();
  const files = records.reduce((total, record) => total + record.fileCount, 0);
  const tables = records.reduce((total, record) => total + record.analysis.raw_data.tables.length, 0);
  const pending = records.flatMap(toReviewItems).filter((item) => isOpen(item.status)).length;
  return (
    <section className="metrics-grid">
      <Metric label="Saved analyses" value={records.length} />
      <Metric label="Source files" value={files} />
      <Metric label="Raw data tables" value={tables} />
      <Metric label="Open review items" value={pending} />
    </section>
  );
}

function formatSize(bytes: number | null) {
  if (bytes === null) return "Unavailable";
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + " KiB";
  return (bytes / 1024 ** 2).toFixed(1) + " MiB";
}

function Metric({ label, value }: { label: string; value: string | number }) {
  return (
    <article className="metric-card">
      <span>{label}</span>
      <strong>{value}</strong>
    </article>
  );
}
