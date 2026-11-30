import "./index.css";
// R66：打印样式表（@media print——阅读视图「存储为 PDF」纯版式；壳菜单与
// window.print() 双入口共用）。
import "./print.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import {
  componentStackOf,
  installGlobalErrorReporting,
  reportRendererDiagnostic,
  stackOf,
  errorMessageOf,
} from "./lib/renderer-diagnostics";

// R94 批一（1731 号）：渲染进程诊断通道——全局 error / unhandledrejection
// 监听先行安装（先于 React 装配：装配期的抛错也要有归处）。
installGlobalErrorReporting();

// React 19 根三回调：未捕获/边界捕获/可恢复错误统一进诊断通道（R94 §3.3）。
// onCaughtError 与 ErrorBoundary.componentDidCatch 对同一错误双通道触发，
// 由上报器同签名 30s 去重收敛为一条（边界通道先报）。
createRoot(document.getElementById("root")!, {
  onUncaughtError: (error, errorInfo) => {
    reportRendererDiagnostic({
      kind: "react-uncaught",
      message: errorMessageOf(error),
      stack: stackOf(error),
      componentStack: componentStackOf(errorInfo),
    });
  },
  onCaughtError: (error, errorInfo) => {
    reportRendererDiagnostic({
      kind: "react-caught",
      message: errorMessageOf(error),
      stack: stackOf(error),
      componentStack: componentStackOf(errorInfo),
    });
  },
  onRecoverableError: (error, errorInfo) => {
    reportRendererDiagnostic({
      kind: "react-recoverable",
      message: errorMessageOf(error),
      stack: stackOf(error),
      componentStack: componentStackOf(errorInfo),
    });
  },
}).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
