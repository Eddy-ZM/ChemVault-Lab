import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { fetchWithAuth, startUserSystemLogin } from "../auth/client";
import { useSession } from "../auth/session-state";

type Member = {
  id: string;
  role: string;
  status: string;
  userId?: string;
  invitedEmail?: string;
  expiresAt?: string;
};
type CreatedInvite = Member & { inviteUrl: string };

const scope = "Members can preview this custom workspace’s projects and analyses. Membership does not grant access to original files or permission to edit analyses.";
const disabled: Record<string, string> = {
  disabled: "Workspace sharing is disabled.",
  personal: "Personal workspaces are private.",
  "user-system-required": "Sign in with ChemVault User System to manage sharing.",
};

function RoleOptions({ owner }: { owner: boolean }) {
  return <>
    <option value="viewer">Viewer</option>
    <option value="member">Member</option>
    {owner && <option value="admin">Admin</option>}
  </>;
}

export function WorkspaceMembers({ id, role }: { id: string; role: string }) {
  const { user } = useSession();
  return <MemberList key={JSON.stringify([id, role, user?.id])} id={id} role={role} />;
}

function MemberList({ id, role }: { id: string; role: string }) {
  const path = "/api/workspaces/" + encodeURIComponent(id);
  const owner = role === "owner";
  const manages = owner || role === "admin";
  const [people, setPeople] = useState<Member[]>([]);
  const [sharing, setSharing] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState<CreatedInvite>();
  const [copyMessage, setCopyMessage] = useState("");
  const [confirm, setConfirm] = useState("");
  const [revision, setRevision] = useState(0);
  const privateLink = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let active = true;
    void fetchWithAuth(path + "/members").then(async (response) => {
      const state = response.headers.get("X-Lab-Workspace-Sharing") || "disabled";
      const data = await response.json() as Member[] | { error?: string };
      if (!active) return;
      if (!response.ok || !Array.isArray(data)) throw new Error(("error" in data && data.error) || "Could not load members.");
      setSharing(state);
      setPeople(data);
    }).catch((reason) => { if (active) setError(reason.message); });
    return () => { active = false; };
  }, [path, revision]);

  async function update(method: "POST" | "PATCH" | "DELETE", target: string, form?: HTMLFormElement) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const url = path + (method === "POST" ? "/invites" : "/members/" + encodeURIComponent(target));
      const response = await fetchWithAuth(url, {
        method, headers: { "Content-Type": "application/json" },
        body: form ? JSON.stringify(Object.fromEntries(new FormData(form))) : undefined,
      });
      const data = await response.json() as CreatedInvite & { error?: string };
      if (!response.ok) throw new Error(data.error || "Could not update members.");
      if (method === "POST") {
        setLink(data);
        setCopyMessage("");
        form?.reset();
      }
      if (method === "DELETE" && target === link?.id) setLink(undefined);
      setConfirm("");
      setRevision((value) => value + 1);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not update members.");
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>, target = "") {
    event.preventDefault();
    void update(target ? "PATCH" : "POST", target, event.currentTarget);
  }

  async function copy() {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link.inviteUrl);
      setCopyMessage("Copied. Send it privately to the invited person.");
    } catch {
      privateLink.current?.select();
      setCopyMessage("Copy the selected link and send it privately.");
    }
  }

  return (
    <section className="data-section" aria-label="Workspace members">
      <h2>Workspace members</h2>
      {error && <p role="alert" className="form-error">{error}</p>}
      {!sharing && !error && <p role="status">Loading members…</p>}
      {sharing && sharing !== "enabled" && <p>{disabled[sharing] || disabled.disabled}</p>}
      {sharing === "enabled" && <>
        <p>{scope}</p>
        {manages && <>
          <form className="form-actions" onSubmit={(event) => submit(event)}>
            <label>Invitee email<input type="email" name="email" required maxLength={254} /></label>
            <label>Role<select name="role" className="button secondary compact"><RoleOptions owner={owner} /></select></label>
            <button className="button primary compact" type="submit" disabled={busy || !!link}>Create private link</button>
          </form>
          <p>No email is sent. Only the invited email can accept a link. It expires in seven days.</p>
          {link && (
            <div className="issue-list">
              <label>Private link for {link.invitedEmail} · shown once
                <input ref={privateLink} readOnly value={link.inviteUrl} onFocus={(event) => event.target.select()} />
              </label>
              <div className="form-actions">
                <button className="button primary compact" onClick={() => void copy()}>Copy link</button>
                <button className="button secondary compact" onClick={() => setLink(undefined)}>Hide link</button>
              </div>
              <p role="status">{copyMessage || "Copy this link before hiding it or leaving the page."}</p>
            </div>
          )}
        </>}
        <div className="table-wrap">
          <table>
            <thead><tr><th>Member</th><th>Status</th><th>Role</th>{manages && <th>Access</th>}</tr></thead>
            <tbody>{people.map((person) => {
              const pending = person.status === "invited";
              const editable = manages && person.role !== "owner" && (owner || person.role !== "admin");
              const label = person.invitedEmail || person.userId || "Member";
              const expiry = pending && person.expiresAt ? new Date(person.expiresAt) : null;
              return (
                <tr key={person.id}>
                  <td>{label}</td>
                  <td>{expiry ? (expiry.getTime() <= Date.now() ? "Expired" : "Invited until " + expiry.toLocaleDateString()) : "Active"}</td>
                  <td>{editable ? (
                    <form className="form-actions" onSubmit={(event) => submit(event, person.id)}>
                      <select className="button secondary compact" aria-label={"Role for " + label} name="role" defaultValue={person.role}>
                        <RoleOptions owner={owner} />
                      </select>
                      <button className="button secondary compact" disabled={busy}>Save role</button>
                    </form>
                  ) : person.role}</td>
                  {manages && <td>{editable && (confirm === person.id ? (
                    <div className="form-actions">
                      <button className="button danger compact" disabled={busy} onClick={() => void update("DELETE", person.id)}>Confirm</button>
                      <button className="button secondary compact" disabled={busy} onClick={() => setConfirm("")}>Cancel</button>
                    </div>
                  ) : (
                    <button className="button danger compact" disabled={busy} onClick={() => setConfirm(person.id)}>
                      {pending ? "Revoke invite" : "Remove"}
                    </button>
                  ))}</td>}
                </tr>
              );
            })}</tbody>
          </table>
        </div>
      </>}
    </section>
  );
}

// Keep the private fragment out of login redirects. A single tab can recover
// it once after sign-in, and only for this exact invitation.
function readToken(key: string) {
  const fragment = new URLSearchParams(window.location.hash.slice(1));
  if (fragment.has("token")) return fragment.get("token") || "";
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) || "null");
    return saved?.until > Date.now() && typeof saved.token === "string" ? saved.token : "";
  } catch { return ""; }
}

export function AcceptInvite({ inviteId }: { inviteId: string }) {
  return <Invitation key={inviteId} id={inviteId} />;
}

function Invitation({ id }: { id: string }) {
  const { state, user } = useSession();
  const key = "lab_invite_" + id;
  const [token, setToken] = useState(() => readToken(key));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [joined, setJoined] = useState<{ name: string; id: string }>();
  const valid = /^[a-f0-9]{64}$/.test(token) && /^[a-zA-Z0-9_-]{1,100}$/.test(id);
  const ready = state === "verified" && user?.provider === "user-system";

  useLayoutEffect(() => {
    window.history.replaceState(window.history.state, "", window.location.pathname);
    try { sessionStorage.removeItem(key); } catch { /* Tab storage may be unavailable. */ }
  }, [key]);

  async function signIn() {
    setBusy(true);
    try {
      sessionStorage.setItem(key, JSON.stringify({ token, until: Date.now() + 15 * 60_000 }));
      await startUserSystemLogin("/workspaces/invites/" + encodeURIComponent(id) + "/accept");
    } catch {
      try { sessionStorage.removeItem(key); } catch { /* Nothing to clear. */ }
      setError("Could not start sign-in. Sign in to Lab first, then reopen the invitation.");
      setBusy(false);
    }
  }

  async function join() {
    setBusy(true);
    setError("");
    try {
      const response = await fetchWithAuth("/api/workspaces/invites/" + encodeURIComponent(id) + "/accept", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }),
        referrerPolicy: "no-referrer",
      });
      const data = await response.json() as { workspace: { name: string; id: string }; error?: string };
      if (!response.ok) {
        if ([404, 409, 410].includes(response.status)) setToken("");
        throw new Error(data.error || "Unable to accept the invitation.");
      }
      setJoined(data.workspace);
      setToken("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Unable to accept the invitation.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="site-container workspace-page">
      <section className="data-section">
        <h1>{joined ? "Joined " + joined.name : "Workspace invitation"}</h1>
        {error && <p role="alert" className="form-error">{error}</p>}
        {joined ? (
          <a href={`/workspaces/${encodeURIComponent(joined.id)}/members`}>Open workspace</a>
        ) : !valid ? (
          <p>Open the complete private link or ask a workspace administrator for a new invitation.</p>
        ) : state === "checking" ? (
          <p>Checking your sign-in…</p>
        ) : <>
          <p>{scope}</p>
          <p>{ready ? `Signed in as ${user.email || user.name}.` : "Sign in with the invited ChemVault email."}</p>
          <div className="form-actions">
            {ready && <button className="button primary" disabled={busy} onClick={() => void join()}>Accept invitation</button>}
            <button className="button secondary" disabled={busy} onClick={() => void signIn()}>
              {ready ? "Use another account" : "Sign in with ChemVault"}
            </button>
          </div>
        </>}
      </section>
    </div>
  );
}
