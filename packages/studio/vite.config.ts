import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { resolve } from "node:path";
import { themeBootInlinePlugin } from "./src/build/theme-boot-inline";

export default defineConfig({
  // 1824 号：themeBootInlinePlugin 把 src/lib/theme-boot.ts 编译成内联经典脚本
  // 注入 index.html 标记位（首屏主题引导，先于首绘）。
  plugins: [react(), tailwindcss(), themeBootInlinePlugin()],
  resolve: {
    alias: {
      "@": resolve(__dirname, "src"),
    },
  },
  server: {
    port: 4567,
    proxy: {
      "/api/v1/events": {
        target: `http://localhost:${process.env.INKOS_STUDIO_PORT ?? "4569"}`,
        // Preserve the browser's Host/Origin pair for the local API boundary.
        changeOrigin: false,
        // SSE needs unbuffered streaming — bypass http-proxy response handling
        selfHandleResponse: true,
        configure: (proxy) => {
          proxy.on("proxyRes", (proxyRes, _req, res) => {
            res.writeHead(proxyRes.statusCode ?? 200, proxyRes.headers);
            proxyRes.pipe(res);
          });
        },
      },
      "/api": {
        target: `http://localhost:${process.env.INKOS_STUDIO_PORT ?? "4569"}`,
        changeOrigin: false,
      },
    },
  },
});
