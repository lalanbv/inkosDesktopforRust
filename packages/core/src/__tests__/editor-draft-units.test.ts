import { describe, expect, it } from "vitest";
import { shouldOfferDraft, draftStorageKey, editorBaselineHash } from "../state/editor-draft.js";

/**
 * R91（1729 号）：编辑会话耐久性纯函数单元——基线指纹（FNV-1a 64）双端同构
 * 镜像（Rust utils/editor_draft.rs 同值）+ 恢复判定语义补充（golden 向量之外
 * 的边界：同一内容重复判定、不同长度内容指纹互异）。
 */
describe("editor-draft 纯函数（R91/1729 号）", () => {
  it("editorBaselineHash 与仓内 FNV-1a 64 先例同值（UTF-8 字节序）", () => {
    // FNV-1a 64 空串 = 偏移基 0xcbf29ce484222325
    expect(editorBaselineHash("")).toBe("cbf29ce484222325");
    // 已知值：FNV-1a 64("a") = af63dc4c8601ec8c
    expect(editorBaselineHash("a")).toBe("af63dc4c8601ec8c");
  });

  it("editorBaselineHash 对不同内容产生不同指纹（含多字节中文）", () => {
    const hashes = ["正文一", "正文二", "正文一\n\n追加段落", "正文一"]
      .map((content) => editorBaselineHash(content));
    expect(hashes[0]).toBe(hashes[3]);
    expect(hashes[0]).not.toBe(hashes[1]);
    expect(hashes[0]).not.toBe(hashes[2]);
    expect(hashes[1]).not.toBe(hashes[2]);
  });

  it("shouldOfferDraft：重复判定确定性（同输入恒同输出）", () => {
    const first = shouldOfferDraft("h1", "h1", "h2");
    const second = shouldOfferDraft("h1", "h1", "h2");
    expect(first).toBe(second);
    expect(first).toBe("offer");
  });

  it("draftStorageKey 与 editorBaselineHash 配合：章隔离键稳定", () => {
    const key = draftStorageKey("book-x", 7);
    expect(key).toBe("book-x::7");
    expect(draftStorageKey("book-x", 7)).toBe(key);
  });
});
