import { KeyRound, LogIn, LogOut, UserRound } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useSession } from "../auth/session-state";
import { clearSession, login, startUserSystemLogin } from "../auth/client";
import { useAnimatedPresence } from "../hooks/useAnimatedPresence";

export function LoginPanel() {
  const [open, setOpen] = useState(false);
  const { mounted, state } = useAnimatedPresence(open, 150);
  const { user, state: session } = useSession();
  const [name, setName] = useState("");
  const [accessCode, setAccessCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const panelRef = useRef<HTMLDivElement | null>(null);

  const toggle = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (open && mounted) panelRef.current?.querySelector<HTMLButtonElement>(".login-popover button")?.focus();
  }, [open, mounted]);

  useEffect(() => {
    if (!mounted) return;

    const closeWithEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        toggle.current?.focus();
      }
    };
    const closeFromOutside = (event: PointerEvent) => {
      if (!panelRef.current?.contains(event.target as Node)) setOpen(false);
    };

    const closeOnBlur = (event: FocusEvent) => {
      if (!panelRef.current?.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("focusin", closeOnBlur);
    window.addEventListener("keydown", closeWithEscape);
    window.addEventListener("pointerdown", closeFromOutside);
    return () => {
      window.removeEventListener("focusin", closeOnBlur);
      window.removeEventListener("keydown", closeWithEscape);
      window.removeEventListener("pointerdown", closeFromOutside);
    };
  }, [mounted]);

  if (session === "checking") return <span className="session-check" role="status">Checking…</span>;

  if (user) {
    return (
      <div className="login-chip">
        <UserRound size={16} />
        <span>{user.name}</span>
        <button
          type="button"
          onClick={() => {
            clearSession();
          }}
          aria-label="Sign out"
        >
          <LogOut size={15} />
        </button>
      </div>
    );
  }

  return (
    <div className="login-panel" ref={panelRef}>
      <button ref={toggle} className="button secondary compact" type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <LogIn size={16} />
        Sign in
      </button>
      {mounted && (
        <div className="login-popover" data-state={state} inert={!open}>
          {session === "expired" && <p role="status">Session expired. Sign in again.</p>}
          {session === "unavailable" && <p role="status">Could not verify your session. Reconnect and refresh.</p>}
          <button
            className="button primary"
            type="button"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setError("");
              try {
                await startUserSystemLogin();
              } catch (caught) {
                setError(caught instanceof Error ? caught.message : "User System sign-in failed");
                setBusy(false);
              }
            }}
          >
            <UserRound size={17} />
            {busy ? "Opening User Center" : "Sign in with User Center"}
          </button>
          <details className="local-login-fallback">
            <summary>
              <KeyRound size={15} />
              Local access code fallback
            </summary>
            <form
              onSubmit={async (event) => {
                event.preventDefault();
                setBusy(true);
                setError("");
                try {
                  await login(name || "Lab operator", accessCode);
                  setOpen(false);
                } catch (caught) {
                  setError(caught instanceof Error ? caught.message : "Login failed");
                } finally {
                  setBusy(false);
                }
              }}
            >
              <label>
                Name
                <input value={name} onChange={(event) => setName(event.target.value)} placeholder="Lab operator" />
              </label>
              <label>
                Access code
                <input
                  value={accessCode}
                  onChange={(event) => setAccessCode(event.target.value)}
                  required
                  autoComplete="current-password"
                  placeholder="Private workspace code"
                  type="password"
                />
              </label>
              <button className="button secondary" type="submit" disabled={busy}>
                Sign in with access code
              </button>
            </form>
          </details>
          {error && <p className="form-error" role="alert">{error}</p>}
        </div>
      )}
    </div>
  );
}
