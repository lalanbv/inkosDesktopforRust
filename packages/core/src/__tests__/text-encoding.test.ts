import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createReadTool } from "../agent/agent-tools.js";
import { ingestMaterial } from "../materials/ingest.js";
import {
  decodeTextWithEncoding,
  detectAndDecodeText,
  SUPPORTED_TEXT_ENCODINGS,
  type TextEncodingDetection,
} from "../utils/text-encoding.js";

/**
 * R82（1750 号）：文本编码自动探测与解码——共享 golden 双端同读
 * （Rust `engine-rs/src/utils/text_encoding.rs` `include_str!` 逐字节断言）。
 */
describe("文本编码探测 golden（R82/1750 号）", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const golden = JSON.parse(
    readFileSync(join(here, "golden", "text-encoding-vectors.json"), "utf-8"),
  ) as {
    vectors: ReadonlyArray<{
      name: string;
      bytesBase64: string;
      expected: TextEncodingDetection;
    }>;
  };

  it("9 向量逐格锁定（UTF-8/BOM/UTF-16LE·BE/GB18030/Big5/短样本低置信/二进制）", () => {
    expect(golden.vectors.length).toBeGreaterThanOrEqual(8);
    for (const vector of golden.vectors) {
      const bytes = new Uint8Array(Buffer.from(vector.bytesBase64, "base64"));
      expect(
        detectAndDecodeText(bytes),
        `编码探测漂移: ${vector.name}`,
      ).toEqual(vector.expected);
    }
  });

  it("decodeTextWithEncoding 支持手动切换编码并正确剥离 BOM", () => {
    expect(SUPPORTED_TEXT_ENCODINGS).toContain("gb18030");
    expect(SUPPORTED_TEXT_ENCODINGS).toContain("big5");
    const utf8Bom = new Uint8Array(
      Buffer.from("77u/56ys5LiA56ugIOWQq+etvuWQjeahowoK5q2j5paH44CC", "base64"),
    );
    expect(decodeTextWithEncoding(utf8Bom, "utf-8")).toBe("第一章 含签名档\n\n正文。");
    const big5Bytes = new Uint8Array(
      Buffer.from(
        "ssSkQLO5IK23sF+rQ7XTCgqqTLDKuEO2fcL5srShQbWhpX6kd6xPvMem4qhJqEmhQb9PpPWlvKn6oUOlTK+4sF+orajToUGoq6jsqvmrZaFBrN2127u3s0KquqRzvHahQaTfpKSpv7VNqfql1aRGs1ymaKjGsaGhQw==",
        "base64",
      ),
    );
    expect(decodeTextWithEncoding(big5Bytes, "big5")).toContain("林動睜開雙眼");
  });

  it("接线：createReadTool 与 ingestMaterial 无乱码读取 GBK 老稿并拒收二进制（R82/1750）", async () => {
    const root = await mkdtemp(join(tmpdir(), "r82-read-gbk-"));
    try {
      const workDir = join(root, "works", "b1", "source");
      await mkdir(workDir, { recursive: true });
      const gbkBytes = Buffer.from(
        "tdrSu9XCILfnxvDH4Ma8CgrB1rav1fa/qsur0dujrLSwzeLS0crHxLrJq7PBs8GjrLXGu/DOtMP3oaPL+9W+xvDJ7cC0o6zX37W9w8XHsKOsv7TXxdS2tKa1xMm907CjrNDE1tC69si7w/ew18HL0O224MrCx+mhow==",
        "base64",
      );
      const gbkPath = join(workDir, "legacy_gbk.txt");
      await writeFile(gbkPath, gbkBytes);
      await writeFile(join(workDir, "blob.bin"), Buffer.from([0x00, 0xff, 0x01, 0x02]));

      const readTool = createReadTool(root, { workId: "b1" });
      const res = await readTool.execute("gbk-read", { path: "b1/source/legacy_gbk.txt" });
      const text = (res.content[0] as { text: string }).text;
      expect(text).toContain("第一章 风起青萍");
      expect(text).toContain("林动睁开双眼");
      expect((res.details as { encoding?: string }).encoding).toBe("gb18030");

      await expect(
        readTool.execute("bin-read", { path: "b1/source/blob.bin" }),
      ).rejects.toMatchObject({ code: "WORK_FILE_NOT_TEXT" });

      const material = await ingestMaterial(root, {
        sourceKind: "file",
        filePath: "works/b1/source/legacy_gbk.txt",
        filename: "legacy_gbk.txt",
        purpose: "reference",
      });
      const materialMarkdown = readFileSync(join(root, material.markdownPath), "utf-8");
      expect(materialMarkdown).toContain("第一章 风起青萍");
      expect(materialMarkdown).toContain("林动睁开双眼");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
