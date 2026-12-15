import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { SessionProvider } from "./auth/Session";
import { withoutFileName } from "./files/filesImport";
import App from "./App";

// Remove legacy name hints before mounting the router or checking a session.
const initial = new URL(window.location.href);
if (initial.searchParams.has("fileName")) initial.searchParams.delete("fileName");
if (initial.pathname === "/auth/callback") {
  const next = initial.searchParams.get("next");
  if (next && next !== withoutFileName(next)) initial.searchParams.set("next", withoutFileName(next));
}
if (initial.href !== window.location.href) history.replaceState(history.state, "", initial);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SessionProvider><App /></SessionProvider>
  </StrictMode>
);

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  });
}
