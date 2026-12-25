import { AcceptInvite, WorkspaceMembers } from "../components/WorkspaceMembers";
import { useEffect, useState, type FormEvent } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { fetchWithAuth, getStoredUser } from "../auth/client";
import { getCollection, type Project, type Workspace } from "../hooks/useProjects";

export function ProjectsPage() {
  const { id, inviteId } = useParams();
  const [params] = useSearchParams();
  const [error, setError] = useState("");
  const [spaces, setSpaces] = useState<Workspace[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [spaceId, setSpaceId] = useState(id || params.get("workspaceId") || "");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<{ id: string; name: string; title?: string; type?: string; aim?: string }[]>(
    [],
  );
  const [revision, setRevision] = useState(0);
  const selected = spaceId || spaces[0]?.id || "";

  useEffect(() => {
    if (!getStoredUser()) return;
    let active = true;
    Promise.all([getCollection<Workspace[]>("/api/workspaces"), getCollection<Project[]>("/api/projects")])
      .then(([workspaces, items]) => {
        if (active) {
          setSpaces(workspaces);
          setProjects(items);
        }
      })
      .catch((err: Error) => {
        if (active) setError(err.message);
      });
    return () => {
      active = false;
    };
  }, [revision]);

  const activeSpace = spaces.find((item) => item.id === selected);
  const shared = !!activeSpace && activeSpace.role !== "owner";
  useEffect(() => {
    let live = true;
    if (!shared) return;
    getCollection<{ preview: typeof preview }>("/api/workspaces/" + encodeURIComponent(selected))
      .then((data) => {
        if (live) setPreview(data.preview);
      })
      .catch((err: Error) => {
        if (live) setError(err.message);
      });
    return () => {
      live = false;
    };
  }, [selected, shared, revision]);

  if (inviteId) return <AcceptInvite inviteId={inviteId} />;
  async function create(event: FormEvent<HTMLFormElement>, kind: "projects" | "workspaces") {
    event.preventDefault();
    const form = event.currentTarget;
    const name = String(new FormData(form).get("name") || "").trim();
    if (!name || busy) return;
    setError("");
    setBusy(true);
    try {
      const response = await fetchWithAuth("/api/" + kind, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, workspaceId: selected }),
      });
      const data = (await response.json()) as { id: string; error?: string };
      if (!response.ok) throw new Error(data.error || "Could not save.");
      if (kind === "workspaces") setSpaceId(data.id);
      form.reset();
      setRevision((value) => value + 1);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="site-container workspace-page">
      <section className="page-heading">
        <span className="eyebrow">Workspaces</span>
        <h1>Projects</h1>
        <p>Group documents by course or experiment. New workspaces are private.</p>
      </section>
      {!getStoredUser() ? (
        <Link className="button primary" to="/login">
          Sign in to Lab
        </Link>
      ) : (
        <>
          {error && <p role="alert">{error}</p>}
          <div className="hero-actions">
            <label>
              Workspace{" "}
              <select
                value={selected}
                onChange={(e) => {
                  setPreview([]);
                  setSpaceId(e.target.value);
                }}
              >
                {spaces.map((space) => (
                  <option key={space.id} value={space.id}>
                    {space.name}
                  </option>
                ))}
              </select>
            </label>
            <Link className="button secondary" to="/documents">
              All documents
            </Link>
          </div>
          {activeSpace && !selected.startsWith("lab-workspace-") && (
            <WorkspaceMembers id={selected} role={activeSpace.role} key={selected} />
          )}
          {shared && (
            <section>
              <h2>Shared project previews</h2>
              {preview.map((row, index) => (
                <article className="export-card" key={row.id + index}>
                  <strong>{row.name}</strong>
                  {row.title && (
                    <p>
                      {row.title} · {row.type}
                    </p>
                  )}
                  {row.aim && <p>{row.aim}</p>}
                </article>
              ))}
            </section>
          )}
          <div className="export-grid">
            {projects
              .filter((project) => project.workspaceId === selected)
              .map((project) => (
                <article className="export-card" key={project.id}>
                  <strong>{project.name}</strong>
                  <div className="hero-actions">
                    <Link to={`/documents?projectId=${encodeURIComponent(project.id)}`}>Documents</Link>
                    <Link to={`/analyse?projectId=${encodeURIComponent(project.id)}`}>Upload</Link>
                  </div>
                </article>
              ))}
          </div>
          {(["projects", "workspaces"] as const)
            .filter((kind) => !shared || kind === "workspaces")
            .map((kind) => (
              <form className="analysis-form" key={kind} onSubmit={(e) => void create(e, kind)}>
                <label>
                  {kind === "projects" ? "New project" : "New workspace"}
                  <input name="name" required maxLength={160} placeholder="Name" />
                </label>
                <button
                  type="submit"
                  disabled={busy || (kind === "projects" && !selected)}
                  className="button secondary"
                >
                  Create {kind === "projects" ? "project" : "workspace"}
                </button>
              </form>
            ))}
        </>
      )}
    </div>
  );
}
