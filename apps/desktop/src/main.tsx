import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { makeApiClient } from "./api/client";
import { resolveApiBaseUrl } from "./lib/runtime";
import "./styles.css";

const root = document.getElementById("root");
if (root === null) throw new Error("Missing #root element");

createRoot(root).render(
  <StrictMode>
    <App api={makeApiClient(resolveApiBaseUrl())} />
  </StrictMode>,
);
