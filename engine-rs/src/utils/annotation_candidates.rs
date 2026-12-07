//! R103 批二（1802 号）：批注统一修改——修改报告解析校验与候选留存形态。
//!
//! 与 packages/core/src/utils/annotation-candidates.ts 逐值同构，共享 golden
//! packages/studio/src/__tests__/golden/annotation-candidates-vectors.json
//! 双端 include_str 同读。
//!
//! - 修改报告：LLM 对「正文 + 该章未决批注清单」产出的定点修改块列表。
//!   **回链规则**：每块必须引用本章一条未决批注的编号（annotationId），
//!   引用未知/非未决编号 = 整份报告失败不落盘（深化四 §4.3）。
//! - 块定位：findStart/findEnd（UTF-16 码元，含标题行的盘上正文坐标——与
//!   批一锚点同坐标系）必须逐字命中正文，否则整份报告失败。宁缺勿错。
//! - 候选留存：按章边车 story/runtime/chapter-NNNN.annotation-candidates.json
//!   （与批注边车同族前缀——章合并/重排产物重编号整族跟走；章替换事务的
//!   clear 保留名单同族补该后缀）。basedOnHash 记生成时正文指纹；逐块采纳
//!   前盘上正文指纹必须与之相等，否则 409
//!   ANNOTATION_CANDIDATE_BASELINE_CONFLICT。

use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// 一次统一修改处理的未决批注上限（超出 400 拒绝，不静默截断）。
pub const MAX_ANNOTATIONS_PER_REVISE: usize = 100;
/// 修改报告块 summary 上限（码元）。
pub const MAX_CANDIDATE_SUMMARY: usize = 200;
/// 修改报告块 find 上限（码元）。
pub const MAX_CANDIDATE_FIND: usize = 5000;
/// 修改报告块 replace 上限（码元）。
pub const MAX_CANDIDATE_REPLACE: usize = 5000;

/// 候选块状态（存储态三值：待采纳/已采纳/已忽略）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AnnotationCandidateStatus {
    #[serde(rename = "pending")]
    Pending,
    #[serde(rename = "adopted")]
    Adopted,
    #[serde(rename = "dismissed")]
    Dismissed,
}

/// 候选块（按章边车 blocks 的存储形态；块身份 = 批注编号）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationCandidateBlock {
    pub annotation_id: String,
    pub summary: String,
    pub find: String,
    pub replace: String,
    pub find_start: u32,
    pub find_end: u32,
    pub status: AnnotationCandidateStatus,
}

/// 按章候选边车文件形态。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationCandidatesFile {
    pub version: u32,
    /// 每次成功写操作 +1（生成覆盖/采纳/忽略）。
    pub revision: u32,
    pub chapter: u32,
    /// 生成时正文的基线指纹；采纳前盘上正文指纹必须与之相等（409 守卫）。
    pub based_on_hash: String,
    pub created_at: String,
    pub blocks: Vec<AnnotationCandidateBlock>,
}

/// 校验通过的修改报告块（报告解析产物；find 已逐字核实）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModificationReportBlock {
    pub annotation_id: String,
    pub summary: String,
    pub find: String,
    pub replace: String,
    pub find_start: u32,
    pub find_end: u32,
}

/// 候选边车缺省形态（文件不存在/损坏时按空表起步——损坏不硬拒，宽松读）。
pub fn default_candidates_file(chapter: u32) -> AnnotationCandidatesFile {
    AnnotationCandidatesFile {
        version: 1,
        revision: 0,
        chapter,
        based_on_hash: String::new(),
        created_at: String::new(),
        blocks: Vec::new(),
    }
}

/// 候选边车宽松读：JSON 解析失败或任何必需键形态不符统一兜默认空表
/// （serde 严格形态 + unwrap_or_else 默认——与批注边车同语义；version/
/// chapter 只查类型不查值）。
pub fn parse_candidates_file(text: &str, chapter: u32) -> AnnotationCandidatesFile {
    serde_json::from_str::<AnnotationCandidatesFile>(text)
        .unwrap_or_else(|_| default_candidates_file(chapter))
}

// ── 路径 ────────────────────────────────────────────────────

/// 候选边车文件名（与批注/上下文边车同族前缀 chapter-NNNN.）。
pub fn candidates_file_name(chapter_number: u32) -> String {
    format!("chapter-{chapter_number:04}.annotation-candidates.json")
}

/// 相对 bookDir 的候选边车路径。
pub fn candidates_relative_path(chapter_number: u32) -> String {
    format!("story/runtime/{}", candidates_file_name(chapter_number))
}

// ── 报告提取与解析（回链校验；错误消息双端同文）─────────────

/// u32 同宽整数守卫（与 TS isU32Like 同语义：整值浮点 12.0 也接受——
/// LLM 产出的 findStart/findEnd 偶见 x.0 字面，serde_json 解析为 f64）。
fn u32_like(value: &serde_json::Value) -> Option<u32> {
    if let Some(v) = value.as_u64() {
        if v <= u32::MAX as u64 {
            return Some(v as u32);
        }
        return None;
    }
    let v = value.as_f64()?;
    if v.fract() == 0.0 && (0.0..=u32::MAX as f64).contains(&v) {
        return Some(v as u32);
    }
    None
}

/// 宽松提取：优先取首段 ``` 围栏（语言标记可有可无，围栏可在前导说明文字
/// 之后），无闭合围栏取原文。与 TS stripReportFence（eval-judge/scene-beats
/// 提取惯用形）扫描式同构；共享向量 fenced-with-prose 用例锁死。
pub fn strip_report_fence(text: &str) -> &str {
    let trimmed = text.trim();
    let Some(open) = trimmed.find("```") else {
        return trimmed;
    };
    let after_open = &trimmed[open + 3..];
    let lang_len: usize = after_open
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric())
        .map(char::len_utf8)
        .sum();
    let body = after_open[lang_len..].trim_start();
    let Some(close) = body.find("```") else {
        return trimmed;
    };
    body[..close].trim()
}

/// 修改报告解析与校验：**回链规则**在此执行——任一块引用本章未决批注之外
/// 的编号、或 find 未逐字命中正文，整份报告失败（缺回链视为失败不落盘）。
/// 通过的块按 (findStart, annotationId) 升序输出（annotationId 为 ASCII，
/// 字节序与码点序同序——1684 跨腿排序口径）。
pub fn parse_modification_report(
    raw: &str,
    content: &str,
    pending: &[String],
) -> Result<Vec<ModificationReportBlock>, String> {
    let text = strip_report_fence(raw);
    let parsed: serde_json::Value = serde_json::from_str(text)
        .map_err(|_| "modification report is not valid JSON".to_string())?;
    let Some(blocks_value) = parsed.get("blocks").and_then(serde_json::Value::as_array) else {
        return Err("modification report is missing blocks array".to_string());
    };
    let pending_ids: HashSet<&str> = pending.iter().map(String::as_str).collect();
    let mut seen: HashSet<&str> = HashSet::new();
    let mut blocks = Vec::with_capacity(blocks_value.len());
    for (index, block) in blocks_value.iter().enumerate() {
        let annotation_id = block
            .get("annotationId")
            .and_then(serde_json::Value::as_str);
        let summary = block.get("summary").and_then(serde_json::Value::as_str);
        let find = block.get("find").and_then(serde_json::Value::as_str);
        let replace = block.get("replace").and_then(serde_json::Value::as_str);
        let find_start = block.get("findStart").and_then(u32_like);
        let find_end = block.get("findEnd").and_then(u32_like);
        let (
            Some(annotation_id),
            Some(summary),
            Some(find),
            Some(replace),
            Some(find_start),
            Some(find_end),
        ) = (annotation_id, summary, find, replace, find_start, find_end)
        else {
            return Err(format!("modification report block {index} is malformed"));
        };
        if !pending_ids.contains(annotation_id) {
            return Err(format!(
                "modification report block references unknown annotation: {annotation_id}"
            ));
        }
        if seen.contains(annotation_id) {
            return Err(format!(
                "modification report block {annotation_id} duplicates annotation"
            ));
        }
        seen.insert(annotation_id);
        // TS `.length` = UTF-16 码元数——长度上限校验与 TS 对齐走 UTF-16
        // 码元计数（chars().count() = 码点数，星形面不等）。
        let summary_units = summary.encode_utf16().count();
        if summary_units == 0 {
            return Err(format!(
                "modification report block {annotation_id} summary must not be empty"
            ));
        }
        if summary_units > MAX_CANDIDATE_SUMMARY {
            return Err(format!(
                "modification report block {annotation_id} summary exceeds {MAX_CANDIDATE_SUMMARY} code units"
            ));
        }
        let find_units = find.encode_utf16().count();
        if find_units == 0 {
            return Err(format!(
                "modification report block {annotation_id} find must not be empty"
            ));
        }
        if find_units > MAX_CANDIDATE_FIND {
            return Err(format!(
                "modification report block {annotation_id} find exceeds {MAX_CANDIDATE_FIND} code units"
            ));
        }
        let replace_units = replace.encode_utf16().count();
        if replace_units > MAX_CANDIDATE_REPLACE {
            return Err(format!(
                "modification report block {annotation_id} replace exceeds {MAX_CANDIDATE_REPLACE} code units"
            ));
        }
        if find == replace {
            return Err(format!(
                "modification report block {annotation_id} find is identical to replace"
            ));
        }
        if find_start >= find_end || (find_end as usize) > content.encode_utf16().count() {
            return Err(format!(
                "modification report block {annotation_id} range is invalid"
            ));
        }
        if utf16_slice(content, find_start, find_end) != find {
            return Err(format!(
                "modification report block {annotation_id} find does not match chapter content at given range"
            ));
        }
        blocks.push(ModificationReportBlock {
            annotation_id: annotation_id.to_string(),
            summary: summary.to_string(),
            find: find.to_string(),
            replace: replace.to_string(),
            find_start,
            find_end,
        });
    }
    blocks.sort_by(|a, b| {
        a.find_start
            .cmp(&b.find_start)
            .then_with(|| a.annotation_id.cmp(&b.annotation_id))
    });
    Ok(blocks)
}

/// UTF-16 码元区间取子串（TS `content.slice(start, end)` 同语义）。
fn utf16_slice(content: &str, start: u32, end: u32) -> String {
    let units: Vec<u16> = content.encode_utf16().collect();
    String::from_utf16_lossy(&units[start as usize..end as usize])
}

/// 候选块正文应用：find 区间替换为 replace（盲替换——采纳路由已在书锁内
/// 逐字核实 slice(findStart, findEnd) === find 之后才调用）。UTF-16 码元域
/// 拼接（TS string 拼接同语义）。
pub fn apply_candidate_block(
    content: &str,
    find_start: u32,
    find_end: u32,
    replace: &str,
) -> String {
    let units: Vec<u16> = content.encode_utf16().collect();
    let replace_units: Vec<u16> = replace.encode_utf16().collect();
    let start = find_start as usize;
    let end = find_end as usize;
    if start > end || end > units.len() {
        return content.to_string();
    }
    let mut next = Vec::with_capacity(units.len() - (end - start) + replace_units.len());
    next.extend_from_slice(&units[..start]);
    next.extend_from_slice(&replace_units);
    next.extend_from_slice(&units[end..]);
    String::from_utf16_lossy(&next)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// R103 批二/1802 号：统一修改报告与候选留存共享向量（与 TS 测试同读
    /// 同一份 golden）。
    const VECTORS: &str = include_str!(
        "../../../packages/studio/src/__tests__/golden/annotation-candidates-vectors.json"
    );

    #[test]
    fn constants_match_shared_vectors() {
        let vectors: serde_json::Value = serde_json::from_str(VECTORS).unwrap();
        assert_eq!(
            vectors["constants"]["perRevise"].as_u64(),
            Some(MAX_ANNOTATIONS_PER_REVISE as u64)
        );
        assert_eq!(
            vectors["constants"]["summary"].as_u64(),
            Some(MAX_CANDIDATE_SUMMARY as u64)
        );
        assert_eq!(
            vectors["constants"]["find"].as_u64(),
            Some(MAX_CANDIDATE_FIND as u64)
        );
        assert_eq!(
            vectors["constants"]["replace"].as_u64(),
            Some(MAX_CANDIDATE_REPLACE as u64)
        );
    }

    #[test]
    fn strip_fence_matches_shared_vectors() {
        let vectors: serde_json::Value = serde_json::from_str(VECTORS).unwrap();
        for vector in vectors["stripFence"].as_array().unwrap() {
            assert_eq!(
                strip_report_fence(vector["input"].as_str().unwrap()),
                vector["expect"].as_str().unwrap(),
                "case {}",
                vector["name"].as_str().unwrap()
            );
        }
    }

    #[test]
    fn parse_modification_report_matches_shared_vectors() {
        let vectors: serde_json::Value = serde_json::from_str(VECTORS).unwrap();
        let content = vectors["content"].as_str().unwrap();
        let pending: Vec<String> = vec![
            "a-000001".to_string(),
            "a-000002".to_string(),
            "a-000003".to_string(),
        ];
        for vector in vectors["parse"].as_array().unwrap() {
            let name = vector["name"].as_str().unwrap();
            let raw = vector["raw"].as_str().unwrap();
            match parse_modification_report(raw, content, &pending) {
                Ok(blocks) => {
                    assert!(vector["expectOk"].as_bool().unwrap(), "case {name} 应失败");
                    let actual = serde_json::to_value(&blocks).unwrap();
                    assert_eq!(actual, vector["expectBlocks"], "case {name}");
                }
                Err(error) => {
                    assert_eq!(
                        Some(error.as_str()),
                        vector["expectError"].as_str(),
                        "case {name}"
                    );
                }
            }
        }
    }

    #[test]
    fn apply_candidate_block_matches_shared_vectors() {
        let vectors: serde_json::Value = serde_json::from_str(VECTORS).unwrap();
        for vector in vectors["apply"].as_array().unwrap() {
            let block = &vector["block"];
            let actual = apply_candidate_block(
                vectors["content"].as_str().unwrap(),
                block["findStart"].as_u64().unwrap() as u32,
                block["findEnd"].as_u64().unwrap() as u32,
                block["replace"].as_str().unwrap(),
            );
            assert_eq!(
                actual,
                vector["expect"].as_str().unwrap(),
                "case {}",
                vector["name"].as_str().unwrap()
            );
        }
    }

    #[test]
    fn file_name_matches_shared_vectors() {
        let vectors: serde_json::Value = serde_json::from_str(VECTORS).unwrap();
        for vector in vectors["fileName"].as_array().unwrap() {
            let chapter = vector["chapter"].as_u64().unwrap() as u32;
            if let Some(expect) = vector["expectName"].as_str() {
                assert_eq!(candidates_file_name(chapter), expect);
            }
            if let Some(expect) = vector["expectRelative"].as_str() {
                assert_eq!(candidates_relative_path(chapter), expect);
            }
        }
    }

    #[test]
    fn parse_candidates_file_matches_shared_vectors() {
        let vectors: serde_json::Value = serde_json::from_str(VECTORS).unwrap();
        for vector in vectors["parseCandidatesFile"].as_array().unwrap() {
            let name = vector["name"].as_str().unwrap();
            let chapter = vector["chapter"].as_u64().unwrap() as u32;
            let file = parse_candidates_file(vector["text"].as_str().unwrap(), chapter);
            if vector.get("expectFallback").is_some() {
                assert_eq!(
                    serde_json::to_value(&file).unwrap(),
                    serde_json::json!({
                        "version": 1, "revision": 0, "chapter": chapter,
                        "basedOnHash": "", "createdAt": "", "blocks": [],
                    }),
                    "case {name}"
                );
            } else {
                let actual = serde_json::to_value(&file).unwrap();
                assert_eq!(actual, vector["expect"], "case {name}");
            }
        }
    }

    #[test]
    fn u32_like_accepts_integer_valued_floats() {
        assert_eq!(u32_like(&serde_json::json!(10)), Some(10));
        assert_eq!(u32_like(&serde_json::json!(10.0)), Some(10));
        assert_eq!(u32_like(&serde_json::json!(-5)), None);
        assert_eq!(u32_like(&serde_json::json!(7.5)), None);
        assert_eq!(u32_like(&serde_json::json!(4294967296u64)), None);
    }
}
