import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { SessionProvider } from "./auth/Session";
import App from "./App";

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
