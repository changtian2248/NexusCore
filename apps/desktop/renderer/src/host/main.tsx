import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { HostApp } from "./HostApp.js";
import "./host.css";

const container = document.getElementById("host-root");
if (container === null) {
  throw new Error("NexusCore UI Host: 找不到 #host-root 挂载点");
}

createRoot(container).render(
  <StrictMode>
    <HostApp />
  </StrictMode>,
);
