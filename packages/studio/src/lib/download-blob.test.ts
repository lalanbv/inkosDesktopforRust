/**
 * R69：下载通道单元面。
 * 1. Content-Disposition 文件名解析纯函数（RFC 5987 star 形态优先、plain
 *    quoted、兜底——与 ExportPreviewCard 导出下载解析次序一致）；
 * 2. 源级守卫：BackupPanel 导出不再调用 `window.open`（壳内回环 URL 被
 *    新窗口处理器拒绝创建窗口——改走 fetch blob + `<a download>` 通道；
 *    验收原文「备份导出不再调用 window.open」的机械钉）。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { fileNameFromDisposition } from "./download-blob";

const here = dirname(fileURLToPath(import.meta.url));

describe("fileNameFromDisposition（R69 下载文件名解析）", () => {
  it("RFC 5987 star 形态优先（UTF-8 文件名解码）", () => {
    const disposition =
      "attachment; filename=\"backup.tar.gz\"; filename*=UTF-8''%E5%A4%87%E4%BB%BD-2026.tar.gz";
    expect(fileNameFromDisposition(disposition, "fallback.bin")).toBe(
      "备份-2026.tar.gz",
    );
  });

  it("plain quoted 形态次之", () => {
    const disposition = 'attachment; filename="inkos-backup.tar.gz"';
    expect(fileNameFromDisposition(disposition, "fallback.bin")).toBe(
      "inkos-backup.tar.gz",
    );
  });

  it("无头 → 兜底名", () => {
    expect(fileNameFromDisposition("", "inkos-backup.tar.gz")).toBe(
      "inkos-backup.tar.gz",
    );
  });
});

describe("R69 源级守卫：备份导出不再调用 window.open", () => {
  it("BackupPanel.tsx 不含 window.open( 调用形态（改走 downloadResponseAsFile 通道）", () => {
    const source = readFileSync(
      join(here, "..", "components", "BackupPanel.tsx"),
      "utf-8",
    );
    // 匹配调用形态 `window.open(`——注释里提到该 API 的说明文字不误咬。
    expect(source.includes("window.open(")).toBe(false);
    expect(source.includes("downloadResponseAsFile")).toBe(true);
  });
});
