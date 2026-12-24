import { registerServiceWorker } from "./lib/registerServiceWorker";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";

if (import.meta.env.DEV && location.pathname === "/benchmark") {
  document.body.innerHTML = "<pre>Running 16,384-member proof…</pre>";
  import("./lib/feedback")
    .then((m) => m.benchmark())
    .then((result) => (document.querySelector("pre")!.textContent = result))
    .catch((e) => (document.body.textContent = String(e)));
} else if (location.pathname === "/feedback") {
  import("./components/Feedback").then(({ default: Feedback }) =>
    createRoot(document.getElementById("root")!).render(<Feedback />),
  );
} else {
  registerServiceWorker();
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );

// Lets a phone open Chaupal with no network, to check a printed notice. Only in a build:
// in development it would serve stale files.
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}
