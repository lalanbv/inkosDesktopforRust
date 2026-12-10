/**
 * 1824 号：把 src/lib/theme-boot.ts 编译成内联经典脚本的 vite 插件。
 *
 * 构建期专用模块——只被 vite.config.ts 与 theme-bootstrap.test.ts 引入，不进
 * 浏览器 bundle（放在 src/ 下是为了受 tsc --noEmit 类型检查覆盖）。
 *
 * 为什么要有它：首屏防闪烁要求引导在 <head> 里同步执行，只能是内联经典脚本；
 * 而手写内联镜像会与 React 侧判据漂移（见 theme-boot.ts 头注）。本插件在
 * transformIndexHtml 里用 vite 自带的 esbuild 把同一份 TS 编译成 IIFE 内联到
 * index.html 的标记位，dev 与 build 走同一条链路。
 *
 * 约束：esbuild 这里只做单文件转译、不打包，故 theme-boot.ts 必须零 import。
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { transformWithEsbuild, type Plugin } from "vite";

/** index.html 里的注入位标记（源码里只留标记，构建产物中被内联脚本替换）。 */
export const THEME_BOOT_MARKER = "<!--inkos:theme-boot:inline-->";

const HERE = dirname(fileURLToPath(import.meta.url));
export const THEME_BOOT_SOURCE = resolve(HERE, "..", "lib", "theme-boot.ts");

/** 把 theme-boot 源码编译成可内联的经典脚本（IIFE）。 */
export function compileThemeBootScript(source: string): Promise<string> {
  return transformWithEsbuild(source, THEME_BOOT_SOURCE, {
    // 经典脚本：同步执行、阻塞解析，先于首绘（module 脚本是 deferred 的）。
    format: "iife",
    target: "es2018",
    charset: "utf8",
    // 内联进每个 HTML 响应，压掉空白。
    minify: true,
    sourcemap: false,
  }).then((result) => result.code);
}

export function themeBootInlinePlugin(): Plugin {
  return {
    name: "inkos:theme-boot-inline",
    // 先于其它 HTML 变换（React 刷新注入等）处理原始 HTML。
    enforce: "pre",
    async transformIndexHtml(html) {
      if (!html.includes(THEME_BOOT_MARKER)) return html;
      const code = await compileThemeBootScript(readFileSync(THEME_BOOT_SOURCE, "utf-8"));
      // R76/1832 号：data-inkos-theme-boot 标记属性——内容安全策略面用它把
      // 这枚「合法应用内联脚本」与未知内联脚本区分开（e2e 违例采集器按属性
      // 取内容算 sha256 加进 script-src 白名单；dist 构建产物审计按属性断言
      // inline 白名单只含它）。
      // 函数式替换：编译产物里的 $ 不被当作替换模式。
      return html.replace(
        THEME_BOOT_MARKER,
        () => `<script data-inkos-theme-boot>\n${code}\n</script>`,
      );
    },
  };
}
