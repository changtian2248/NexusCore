import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../styles/tokens.css";
import "../styles/app.css";
import "../styles/shell.css";
import "../styles/session.css";
import "../styles/panels.css";
import "../styles/team.css";
import { HostApp } from "./HostApp.js";
import "./host.css";
import "../styles/tokens.plain.css";
import "../styles/tokens.abyss.css";
import "../styles/tokens.ember.css";
import { restoreAppearance } from "../lib/appearance.js";
import { restoreLocale } from "../i18n/locale.js";

restoreLocale();
restoreAppearance();

const container = document.getElementById("host-root");
if (container === null) {
  throw new Error("NexusCore UI Host: 找不到 #host-root 挂载点");
}

createRoot(container).render(
  <StrictMode>
    <HostApp />
  </StrictMode>,
);
