import { LogIn, X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { startUserSystemLogin } from "../auth/client";
import { useAnimatedPresence } from "../hooks/useAnimatedPresence";

interface AuthChoiceDialogProps {
  open: boolean;
  onClose: () => void;
  next?: string;
  mode?: "modal" | "panel";
}

export function AuthChoiceDialog({ open, onClose, next = "/analyse", mode = "modal" }: AuthChoiceDialogProps) {
  const { mounted, state } = useAnimatedPresence(open, 180);
  const [error, setError] = useState("");

  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (mode !== "modal" || !mounted || !dialog) return;
    const trigger = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [mode, mounted]);

  if (!mounted) return null;

  const content = (
    <section
      className={mode === "modal" ? "auth-choice-dialog" : "auth-choice-panel"}
      data-state={state}
      aria-label="Choose sign-in before extraction"
    >
      {mode === "modal" && <div className="auth-choice-heading">
        <div>
          <span className="eyebrow">Before extraction</span>
          <h2 id="auth-choice-title">Sign in to start an analysis.</h2>
          <p>ChemVault Lab requires an authenticated account before files can be selected, uploaded, or analysed.</p>
        </div>
        <button className="icon-button auth-choice-close" type="button" onClick={onClose} aria-label="Close sign-in choice">
          <X size={18} />
        </button>
      </div>}
      <div className="auth-choice-grid">
        <article>
          <strong>Continue with User Center</strong>
          <p>Uploads, analysis history, downloads, and usage limits remain attached to your verified account.</p>
          {mode === "modal" && <span>Files are not accepted until sign-in completes.</span>}
          <button
            className="button primary"
            type="button"
            onClick={() => {
              setError("");
              void startUserSystemLogin(next).catch((caught) => {
                setError(caught instanceof Error && !(caught instanceof TypeError)
                  ? caught.message : "Could not reach User Center. Check your connection and try again.");
              });
            }}
          >
            <LogIn size={16} />
            Sign in
          </button>
          {error && (
            <p className="form-error" role="alert" ref={(node) => node?.scrollIntoView({ block: "nearest" })}>
              {error}
            </p>
          )}
        </article>
      </div>
    </section>
  );

  if (mode === "panel") return content;

  return (
    <dialog
      ref={ref}
      className="auth-choice-overlay"
      data-state={state}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      aria-modal="true"
      aria-labelledby="auth-choice-title"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      {content}
    </dialog>
  );
}
