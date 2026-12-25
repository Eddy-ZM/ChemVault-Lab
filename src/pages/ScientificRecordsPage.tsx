import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { getCollection, useProjects } from "../hooks/useProjects";

type Hit = { id: string; documentId: string; recordType: string; label: string; reviewStatus: string; preview: string };
type Results = {
  records: Hit[];
  documents: { id: string; filename: string }[];
  chunks: { id: string; documentId: string; text: string }[];
  unavailable: string[];
  nextOffset: number | null;
};
const empty = { records: [], documents: [], chunks: [], unavailable: [], nextOffset: null };

export function ScientificRecordsPage() {
  const [params, setParams] = useSearchParams();
  const [query, setQuery] = useState(params.get("q") || "");
  const [results, setResults] = useState<Results>(empty);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const { projects } = useProjects();
  const search = params.toString();
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    setResults(empty);
    async function load() {
      const filters = new URLSearchParams(search);
      filters.delete("offset");
      while (active) {
        const page = await getCollection<Results>("/api/search?" + filters);
        if (!active) return;
        setResults((prev) => ({
          records: [...prev.records, ...page.records],
          documents: [...prev.documents, ...page.documents],
          chunks: [...prev.chunks, ...page.chunks],
          unavailable: [...prev.unavailable, ...page.unavailable],
          nextOffset: page.nextOffset,
        }));
        if (page.nextOffset == null) break;
        filters.set("offset", String(page.nextOffset));
      }
    }
    load()
      .catch((err: Error) => {
        if (active) setError(err.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [search]);
  function update(name: string, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(name, value);
    else next.delete(name);
    setParams(next);
  }
  return (
    <div className="site-container workspace-page">
      <section className="page-heading">
        <span className="eyebrow">Scientific records</span>
        <h1>Search the lab database</h1>
        <p>Find chemicals, reactions and measurements. Open the original document to check the evidence.</p>
      </section>
      <form
        className="hero-actions"
        onSubmit={(event) => {
          event.preventDefault();
          update("q", query.trim());
        }}
      >
        <label className="search-box">
          <input
            aria-label="Search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            maxLength={512}
            placeholder="Search records and source text"
          />
        </label>
        <button type="submit" className="button primary">
          Search
        </button>
        <select
          aria-label="Project"
          value={params.get("projectId") || ""}
          onChange={(e) => update("projectId", e.target.value)}
        >
          <option value="">All projects</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <select
          aria-label="Record type"
          value={params.get("recordType") || ""}
          onChange={(e) => update("recordType", e.target.value)}
        >
          <option value="">All records</option>
          <option value="chemical_entity">Chemicals</option>
          <option value="reaction">Reactions</option>
          <option value="measurement">Measurements</option>
        </select>
        <select
          aria-label="Review status"
          value={params.get("reviewStatus") || ""}
          onChange={(e) => update("reviewStatus", e.target.value)}
        >
          <option value="">All statuses</option>
          {["pending", "needs_review", "approved", "corrected", "rejected"].map((status) => (
            <option key={status} value={status}>
              {status.replace("_", " ")}
            </option>
          ))}
        </select>
        <Link to="/documents">Documents</Link>
      </form>
      {error && <p role="alert">{error}</p>}
      {loading && <p role="status">Searching…</p>}
      {!!results.unavailable.length && (
        <p role="status">
          Source text unavailable for {results.unavailable.length} document(s). Stored records are still included.
        </p>
      )}
      {!error && !loading && !results.records.length && <p>No matching scientific records.</p>}
      {!!results.records.length && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Record</th>
                <th>Type</th>
                <th>Value</th>
                <th>Review</th>
              </tr>
            </thead>
            <tbody>
              {results.records.map((row) => (
                <tr key={row.id}>
                  <td>
                    <Link to={"/result/" + row.documentId}>{row.label}</Link>
                  </td>
                  <td>{row.recordType.replace("_", " ")}</td>
                  <td>{row.preview}</td>
                  <td>
                    <Link to={"/documents/" + row.documentId + "/review"}>{row.reviewStatus.replace("_", " ")}</Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {!!params.get("q") &&
        results.documents.map((doc) => (
          <article className="export-card" key={doc.id}>
            <Link to={"/result/" + doc.id}>{doc.filename}</Link>
            {results.chunks
              .filter((row) => row.documentId === doc.id)
              .map((row) => (
                <p key={row.id}>{row.text}</p>
              ))}
          </article>
        ))}
    </div>
  );
}
