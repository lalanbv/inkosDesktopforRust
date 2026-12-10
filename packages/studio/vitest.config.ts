import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@": resolve(__dirname, "src"),
      // Subpath aliases must precede the bare package alias: a string alias also
      // matches `<key>/...`, so the bare entry would otherwise swallow these.
      // The app/build resolves these subpaths via core's package.json "exports"
      // (browser-safe, zod-only); tests resolve them to source like the bare pkg.
      "@actalk/inkos-core/interactive-film/evaluator": resolve(__dirname, "../core/src/interactive-film/evaluator.ts"),
      "@actalk/inkos-core/interactive-film/graph-schema": resolve(__dirname, "../core/src/interactive-film/graph-schema.ts"),
      "@actalk/inkos-core/forecast/schema": resolve(__dirname, "../core/src/forecast/schema.ts"),
      // 399 号：core exports 新增的三个子路径（hook-kind 由 R23 引入）。
      "@actalk/inkos-core/utils/hook-kind": resolve(__dirname, "../core/src/utils/hook-kind.ts"),
      // R119/1819 号：utils/hook-payoff-chapter subpath（伏笔预计回收章号夹紧/评估/解析，浏览器安全）
      "@actalk/inkos-core/utils/hook-payoff-chapter": resolve(__dirname, "../core/src/utils/hook-payoff-chapter.ts"),
      "@actalk/inkos-core/utils/author-report": resolve(__dirname, "../core/src/utils/author-report.ts"),
      "@actalk/inkos-core/utils/author-error-catalog": resolve(__dirname, "../core/src/utils/author-error-catalog.ts"),
      "@actalk/inkos-core/llm/api-format": resolve(__dirname, "../core/src/llm/api-format.ts"),
      // 1057 号：llm/error-copy subpath（运行时错误 zh 承接映射单源，1007 备案②清偿）
      "@actalk/inkos-core/llm/error-copy": resolve(__dirname, "../core/src/llm/error-copy.ts"),
      // 1008 号：models/book subpath（BookStatusSchema 枚举真源，草稿库校验用）
      "@actalk/inkos-core/models/book": resolve(__dirname, "../core/src/models/book.ts"),
      // R47/1640 号：retrieval/global-search subpath（高亮/分词纯函数，⌘P 命中档与章阅读器焦点消费）
      "@actalk/inkos-core/retrieval/global-search": resolve(__dirname, "../core/src/retrieval/global-search.ts"),
      // R60 第三批/1685 号：utils/trash-countdown subpath（回收站倒计时纯算术，浏览器组件专用——别把 state/trash 的 node:fs 链拉进包）
      "@actalk/inkos-core/utils/trash-countdown": resolve(__dirname, "../core/src/utils/trash-countdown.ts"),
      // R91/1729 号：state/editor-draft subpath（草稿恢复判定纯函数+FNV 基线指纹，浏览器安全）
      "@actalk/inkos-core/state/editor-draft": resolve(__dirname, "../core/src/state/editor-draft.ts"),
      // R94 批一/1731 号：utils/sanitize-error subpath（R92 脱敏纯函数；渲染进程
      // 诊断上报消费——不走全 barrel，服务端导出会把 node:* 拖进 client 打包图）
      "@actalk/inkos-core/utils/sanitize-error": resolve(__dirname, "../core/src/utils/sanitize-error.ts"),
      // R93/1734 号：state/stream-gap subpath（SSE 缺口计算纯函数，客户端连接层消费）
      "@actalk/inkos-core/state/stream-gap": resolve(__dirname, "../core/src/state/stream-gap.ts"),
      // R121 批一/1830 号：utils/review-ledger-text subpath（处置账本键面纯文本函数，浏览器安全）
      "@actalk/inkos-core/utils/review-ledger-text": resolve(__dirname, "../core/src/utils/review-ledger-text.ts"),
      // R96 批二/1741 号：state/export-draft-manifest subpath（整书出稿清单+TOC CSS）
      "@actalk/inkos-core/state/export-draft-manifest": resolve(__dirname, "../core/src/state/export-draft-manifest.ts"),
      // R96 批三/1743 号：state/footnotes subpath（脚注解析与出稿渲染）
      "@actalk/inkos-core/state/footnotes": resolve(__dirname, "../core/src/state/footnotes.ts"),
      // R84 批一/1745 号：state/ai-provenance subpath（AI 参与度报告估算与合规元数据，浏览器安全）
      "@actalk/inkos-core/state/ai-provenance": resolve(__dirname, "../core/src/state/ai-provenance.ts"),
      // R72 批二/1718 号：state/typography subpath（排版令牌单源，浏览器安全纯常量，阅读设置消费）
      "@actalk/inkos-core/state/typography": resolve(__dirname, "../core/src/state/typography.ts"),
      // R49/1644 号：state/volumes subpath（卷分组投影纯函数，卷管理卡消费）
      "@actalk/inkos-core/state/volumes": resolve(__dirname, "../core/src/state/volumes.ts"),
      // R51/1653 号：utils/writing-goal subpath（写作目标纯函数，目标面板消费）
      "@actalk/inkos-core/utils/writing-goal": resolve(__dirname, "../core/src/utils/writing-goal.ts"),
      // R52/1656 号：utils/entity-highlight subpath（实体命中集扫描，编辑器 overlay 消费）
      "@actalk/inkos-core/utils/entity-highlight": resolve(__dirname, "../core/src/utils/entity-highlight.ts"),
      // R107/1826 号：utils/entity-codex subpath（关系立场闭集、图谱度量层；依赖链零 node:*，浏览器安全）
      "@actalk/inkos-core/utils/entity-codex": resolve(__dirname, "../core/src/utils/entity-codex.ts"),
      // R53/1657 号：utils/text-diff subpath（章版本比较 diff，历史面消费）
      "@actalk/inkos-core/utils/text-diff": resolve(__dirname, "../core/src/utils/text-diff.ts"),
      // R82/1750 号：utils/text-encoding subpath（编码自动探测与解码，ImportManager 文件导入消费）
      "@actalk/inkos-core/utils/text-encoding": resolve(__dirname, "../core/src/utils/text-encoding.ts"),
      // R118/1812 号：utils/title-candidates subpath（书名候选转义与解析，浏览器安全）
      "@actalk/inkos-core/utils/title-candidates": resolve(__dirname, "../core/src/utils/title-candidates.ts"),
      // R117/1816 号：utils/page-context subpath（助手页面上下文闭集校验与抬头，浏览器安全）
      "@actalk/inkos-core/utils/page-context": resolve(__dirname, "../core/src/utils/page-context.ts"),
      // R89/1752 号：utils/chinese-text subpath（中文成语误写与专名同音/形近检查，浏览器安全）
      "@actalk/inkos-core/utils/chinese-text": resolve(__dirname, "../core/src/utils/chinese-text.ts"),
      // R54/1662 号：prompts/builtin-prompts-data subpath（prompt-packs 端点 builtin 数据）
      "@actalk/inkos-core/prompts/builtin-prompts-data": resolve(__dirname, "../core/src/prompts/builtin-prompts-data.ts"),
      "@actalk/inkos-core": resolve(__dirname, "../core/src/index.ts"),
    },
  },
  test: {
    // .test.tsx：组件冒烟测试（react-dom/server renderToString，无需 DOM 环境）
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    fileParallelism: false,
    // server.ts is large enough that first-load esbuild transforms can exceed
    // Vitest's default 5s timeout on a cold full-suite run.
    testTimeout: 30_000,
    // 902 号实测采纳：threads 池省每文件 fork 开销，isolate:true 语义不变。
    // 2×全量 0 败 38.24s/38.21s vs forks 2×0 败 50.45s/48.55s（-21~24%）。
    // cli 面同款实验否决（6 败稳定复现=process.chdir worker 不支持，
    // 收益微 3.8→3.5s）——forks 留守，勿顺手改 cli。
    pool: "threads",
  },
});
