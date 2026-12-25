import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchWithAuth, startUserSystemLogin } from "../src/auth/client";
import { LabSession, anonymous, type Session } from "../src/auth/session-state";
import { WorkspaceMembers, AcceptInvite } from "../src/components/WorkspaceMembers";

vi.mock("../src/auth/client", () => ({ fetchWithAuth: vi.fn(), startUserSystemLogin: vi.fn() }));

let root: Root;
let container: HTMLDivElement;
const api = vi.mocked(fetchWithAuth);
const token = "c".repeat(64);
const privatePath = "/workspaces/invites/invite123/accept";
const verified: Session = { state: "verified", user: { id: "u", provider: "user-system", name: "User", email: "user@example.org" } };
const button = (label: string) => Array.from(container.querySelectorAll("button")).find((node) => node.textContent === label);
const click = async (label: string) => act(async () => { button(label)!.click(); });
const renderInvitation = async (session: Session) => act(async () => {
  root.render(<StrictMode><LabSession.Provider value={session}><AcceptInvite inviteId="invite123" /></LabSession.Provider></StrictMode>);
});
const list = (extra: object[] = [], sharing = "enabled") => Response.json(
  [{ id: "owner", role: "owner", userId: "owner", status: "active" }, ...extra],
  { headers: { "X-Lab-Workspace-Sharing": sharing } },
);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  history.replaceState(null, "", "/");
  sessionStorage.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("Workspace invite handoff", () => {
  it("keeps the token out of the login URL and joins only after explicit confirmation", async () => {
    history.replaceState(null, "", privatePath + "#token=" + token);
    await renderInvitation(anonymous);
    expect(window.location.hash).toBe("");
    expect(container.innerHTML).not.toContain(token);
    expect(button("Accept invitation")).toBeUndefined();
    await click("Sign in with ChemVault");
    expect(startUserSystemLogin).toHaveBeenCalledWith(privatePath);
    expect(sessionStorage.length).toBe(1);
    expect(localStorage.length).toBe(0);
    await act(async () => root.render(null));
    await renderInvitation(verified);
    expect(sessionStorage.length).toBe(0);
    expect(container.textContent).toContain("user@example.org");
    expect(api).not.toHaveBeenCalled();
    api.mockResolvedValueOnce(Response.json({ workspace: { id: "joined", name: "Joint project" } }));
    await click("Accept invitation");
    expect(api).toHaveBeenCalledWith("/api/workspaces/invites/invite123/accept", expect.objectContaining({
      method: "POST", body: JSON.stringify({ token }), referrerPolicy: "no-referrer",
    }));
    expect(container.querySelector("a")?.pathname).toBe("/workspaces/joined/members");
    expect(button("Accept invitation")).toBeUndefined();
  });

  it("ignores query credentials, invalid links and expired handoffs", async () => {
    sessionStorage.setItem("lab_invite_invite123", JSON.stringify({ token, until: Date.now() - 1 }));
    history.replaceState(null, "", privatePath + "?token=" + token);
    await renderInvitation(verified);
    expect(window.location.search).toBe("");
    expect(sessionStorage.length).toBe(0);
    expect(button("Accept invitation")).toBeUndefined();
    expect(api).not.toHaveBeenCalled();
  });

  it("offers a clean account switch for a valid link opened by the wrong identity", async () => {
    history.replaceState(null, "", privatePath + "#token=" + token);
    await renderInvitation(verified);
    api.mockResolvedValueOnce(Response.json({ error: "Use your invited email." }, { status: 403 }));
    await click("Accept invitation");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Use your invited email.");
    await click("Use another account");
    expect(startUserSystemLogin).toHaveBeenCalledWith(privatePath);
  });
});

describe("Workspace member management", () => {
  it("presents a once-only link, edits a role and confirms revocation", async () => {
    const invite = { id: "m", role: "viewer", status: "invited", invitedEmail: "test@example.org", expiresAt: "2030-01-01" };
    const inviteUrl = "https://lab.example" + privatePath + "#token=" + token;
    api.mockResolvedValueOnce(list()).mockResolvedValueOnce(Response.json({ ...invite, inviteUrl })).mockResolvedValueOnce(list([invite]));
    await act(async () => root.render(<WorkspaceMembers id="shared" role="owner" />));
    expect(container.textContent).toContain("No email is sent");
    container.querySelector<HTMLInputElement>('[name="email"]')!.value = "test@example.org";
    await click("Create private link");
    expect(api).toHaveBeenCalledWith("/api/workspaces/shared/invites", expect.objectContaining({
      method: "POST", body: JSON.stringify({ email: "test@example.org", role: "viewer" }),
    }));
    expect(container.querySelector<HTMLInputElement>("input[readonly]")!.value).toBe(inviteUrl);
    expect(button("Create private link")!.disabled).toBe(true);
    await click("Hide link");
    expect(container.innerHTML).not.toContain(token);
    const updated = { ...invite, role: "member" };
    api.mockResolvedValueOnce(Response.json(updated)).mockResolvedValueOnce(list([updated]));
    container.querySelector<HTMLSelectElement>("tbody select")!.value = "member";
    await click("Save role");
    expect(api).toHaveBeenCalledWith("/api/workspaces/shared/members/m", expect.objectContaining({ method: "PATCH", body: '{"role":"member"}' }));
    await click("Revoke invite");
    expect(api.mock.calls.some(([, options]) => options?.method === "DELETE")).toBe(false);
    api.mockResolvedValueOnce(Response.json({ deleted: true })).mockResolvedValueOnce(list());
    await click("Confirm");
    expect(api).toHaveBeenCalledWith("/api/workspaces/shared/members/m", expect.objectContaining({ method: "DELETE" }));
    expect(container.textContent).not.toContain(invite.invitedEmail);
  });

  it("exposes no controls for disabled sharing or a viewer", async () => {
    api.mockResolvedValueOnce(list([], "disabled")).mockResolvedValueOnce(list());
    await act(async () => root.render(<WorkspaceMembers id="shared" role="owner" />));
    expect(container.textContent).toContain("Workspace sharing is disabled");
    expect(container.querySelector("button")).toBeNull();
    await act(async () => root.render(<WorkspaceMembers id="viewer" role="viewer" />));
    expect(container.textContent).toContain("does not grant access");
    expect(container.querySelector("button")).toBeNull();
  });
});
