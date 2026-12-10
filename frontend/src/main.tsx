import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App, ErrorBoundary } from "./App";
import { SIM, setupDemo } from "./caudal";
import "./styles.css";

const root = createRoot(document.getElementById("root")!);
const render = () =>
  root.render(
    <StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </StrictMode>,
  );

if (SIM) {
  root.render(
    <div className="demo-boot">
      <b>Caudal</b>
      <span>Preparando la demo simulada…</span>
    </div>,
  );
  setupDemo()
    .catch((e) => console.error("No pude arrancar la demo", e))
    .finally(render);
} else {
  render();
}
