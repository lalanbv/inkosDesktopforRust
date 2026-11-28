import "./index.css";
// R66：打印样式表（@media print——阅读视图「存储为 PDF」纯版式；壳菜单与
// window.print() 双入口共用）。
import "./print.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
