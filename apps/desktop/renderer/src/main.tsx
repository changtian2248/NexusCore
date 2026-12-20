import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/shell.css";
import "./styles/session.css";
import "./styles/panels.css";
import "./styles/team.css";
import { App } from "./App.js";
import { restoreAppearance } from "./features/m5/Appearance.js";
import { restoreLocale } from "./i18n/index.js";

restoreAppearance();
restoreLocale();

const container = document.getElementById("root");
if (container === null) {
  throw new Error("NexusCore renderer: 找不到 #root 挂载点");
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
