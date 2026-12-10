#!/usr/bin/env bash
# 在 inkos fork 仓库根构建（mono-repo）。零修改 inkos 源码。
set -euo pipefail
ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"
echo "Installing deps ..."
pnpm install --frozen-lockfile
# R76/1832 号：构建前先断言壳内容安全策略在位（csp 非空 / script-src 锁 self /
# IPC+回环源 / devCsp 分开）——v12「发布打包脚本加断言『策略非空』」。
node scripts/check-shell-csp.mjs --self-check
node scripts/check-shell-csp.mjs
echo "Building inkos (core + cli + studio) ..."
pnpm build
test -f packages/cli/dist/index.js     || { echo "cli dist missing"; exit 1; }
test -f packages/studio/dist/index.html || { echo "studio SPA dist missing"; exit 1; }
# R76/1832 号：构建产物内联脚本白名单审计（inline 只许 data-inkos-theme-boot
# 一枚——生产形态零违例的等价钉面，e2e 的 dev 形态区分不了 dev/生产内联）。
node scripts/check-shell-csp.mjs --dist packages/studio/dist/index.html
echo "OK: inkos built in place (repo root)."
