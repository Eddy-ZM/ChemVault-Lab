import { useEffect, useState, type ReactNode } from "react";
import { fetchWithAuth, getStoredToken, type LabUser } from "./client";

import { LabSession, anonymous, checking, type Session } from "./session-state";

// Only a response from the existing Lab session endpoint can identify the user.
// A transient network failure must not invalidate credentials or clear history.
export function SessionProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session>(() => getStoredToken() ? checking : anonymous);
  useEffect(() => {
    let pending: AbortController | undefined;
    let expiry: number | undefined;
    const refresh = async () => {
      pending?.abort();
      window.clearTimeout(expiry);
      const token = getStoredToken();
      if (!token) {
        setSession(anonymous);
        return;
      }
      const request = new AbortController();
      pending = request;
      setSession(checking);
      try {
        const response = await fetchWithAuth("/api/auth/me", { cache: "no-store", signal: request.signal });
        const data = await response.json() as { authenticated?: boolean; user?: LabUser; expiresAt?: number };
        if (request.signal.aborted || token !== getStoredToken()) return;
        if (response.ok && data.authenticated && data.user?.name && data.expiresAt && data.expiresAt * 1000 > Date.now()) {
          setSession({ state: "verified", user: data.user });
          expiry = window.setTimeout(() => setSession({ state: "expired", user: null }), data.expiresAt * 1000 - Date.now());
        } else {
          setSession({ state: response.status === 401 ? "expired" : "unavailable", user: null });
        }
      } catch {
        if (!request.signal.aborted) setSession({ state: "unavailable", user: null });
      }
    };
    const changed = (event: StorageEvent) => {
      if (!event.key || event.key === "chemvault_lab_token_v1") void refresh();
    };
    void refresh();
    window.addEventListener("chemvault-lab-auth-change", refresh);
    window.addEventListener("storage", changed);
    return () => {
      pending?.abort();
      window.clearTimeout(expiry);
      window.removeEventListener("chemvault-lab-auth-change", refresh);
      window.removeEventListener("storage", changed);
    };
  }, []);
  return <LabSession.Provider value={session}>{children}</LabSession.Provider>;
}
