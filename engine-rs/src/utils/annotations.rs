//! R103 批一（1799 号）：正文批注——锚定四级重定位纯函数与按章边车记录形态。
//!
//! 与 TS `packages/core/src/utils/annotations.ts` 逐值同构，共享 golden
//! `packages/studio/src/__tests__/golden/annotation-anchor-vectors.json`
//! 双端 include_str 同读。偏移单位全部 UTF-16 码元：TS 的 string 索引天然
//! UTF-16，本侧在 `encode_utf16()` 序列上做搜索与区间运算（JS indexOf /
//! charCodeAt 的同构语义），锚区间换算回码点用于 slice 时按码元回展开。

use serde::{Deserialize, Serialize};

/// 批注条目状态（存储态两值；「已失锚」是读取面按锚定位派生的呈现态）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AnnotationStatus {
    Pending,
    Resolved,
}

/// 锚定位四级判定结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AnchorStatus {
    Exact,
    Shifted,
    Fuzzy,
    Missing,
}

/// 锚点：引文 + 前后文 + 创建时的位置（UTF-16，位置为辅）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationAnchor {
    pub quote: String,
    pub prefix: String,
    pub suffix: String,
    pub start: u32,
    pub end: u32,
}

/// 批注回复（R103 批三/1803 号：批注内递增编号 r-NNNNNN；作者追加讨论）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationReply {
    pub id: String,
    pub content: String,
    pub created_at: String,
}

/// 单条批注（按章边车 items 的存储形态）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationItem {
    pub id: String,
    pub status: AnnotationStatus,
    pub content: String,
    pub anchor: AnnotationAnchor,
    /// 建批注时正文（编辑器所见）的基线指纹；不等于当前盘上正文指纹即为针对旧稿。
    pub based_on_hash: String,
    pub created_at: String,
    pub resolved_at: Option<String>,
    /// 解决方式（manual=人工；adopted=批二统一修改候选块被采纳）。
    pub resolution: Option<AnnotationResolution>,
    /// 回复列表（批三/1803；批一落盘文件无此键——serde(default) 补空表）。
    #[serde(default)]
    pub replies: Vec<AnnotationReply>,
}

/// 解决方式。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationResolution {
    pub mode: String,
}

/// 按章边车文件形态。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationFile {
    pub version: u32,
    pub revision: u32,
    pub chapter: u32,
    pub items: Vec<AnnotationItem>,
}

/// 读取面锚定位结果（status + 重定位后的 UTF-16 区间；missing 回传原区间）。
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnchorLocation {
    pub status: AnchorStatus,
    pub start: u32,
    pub end: u32,
}

/// 读取面视图条目：存储条目 + 锚定位派生 + 针对旧稿标记。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationView {
    #[serde(flatten)]
    pub item: AnnotationItem,
    pub location: AnchorLocation,
    pub stale: bool,
}

/// 位移命中：prefix 取尾部的码元数。
pub const ANCHOR_PREFIX_TAIL: usize = 24;
/// 位移命中：suffix 取头部的码元数。
pub const ANCHOR_SUFFIX_HEAD: usize = 24;
/// 模糊命中：quote 取头部的码元数。
pub const ANCHOR_FUZZY_HEAD: usize = 12;
/// 单章批注条数上限（POST 超限 400）。
pub const MAX_ANNOTATIONS_PER_CHAPTER: usize = 500;
/// 批注内容上限（码元）。
pub const MAX_ANNOTATION_CONTENT: usize = 2000;
/// 引文上限（码元）。
pub const MAX_ANNOTATION_QUOTE: usize = 5000;
/// 前后文上限（码元）。
pub const MAX_ANNOTATION_CONTEXT: usize = 500;

/// 边车文件名（与上下文边车同族前缀 chapter-NNNN.）。
pub fn annotations_file_name(chapter_number: u32) -> String {
    format!("chapter-{chapter_number:04}.annotations.json")
}

/// 相对 bookDir 的边车路径。
pub fn annotations_relative_path(chapter_number: u32) -> String {
    let name = annotations_file_name(chapter_number);
    format!("story/runtime/{name}")
}

/// 批注回收站边车文件名（R103 批三/1803；同族前缀 chapter-NNNN.，重编号整族跟走）。
pub fn annotation_trash_file_name(chapter_number: u32) -> String {
    format!("chapter-{chapter_number:04}.annotation-trash.json")
}

/// 相对 bookDir 的批注回收站边车路径。
pub fn annotation_trash_relative_path(chapter_number: u32) -> String {
    format!(
        "story/runtime/{}",
        annotation_trash_file_name(chapter_number)
    )
}

/// 下一个批注编号：现有 a-NNNNNN 的最大数字 +1（空表/无合法编号则 a-000001）。
pub fn next_annotation_id(items: &[AnnotationItem]) -> String {
    let mut max: u64 = 0;
    for item in items {
        let Some(digits) = item.id.strip_prefix("a-") else {
            continue;
        };
        if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        if let Ok(value) = digits.parse::<u64>() {
            if value > max {
                max = value;
            }
        }
    }
    let next = max + 1;
    format!("a-{next:06}")
}

/// 下一个回复编号：该批注现有 r-NNNNNN 的最大数字 +1（批注内递增；批三/1803）。
pub fn next_reply_id(replies: &[AnnotationReply]) -> String {
    let mut max: u64 = 0;
    for reply in replies {
        let Some(digits) = reply.id.strip_prefix("r-") else {
            continue;
        };
        if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        if let Ok(value) = digits.parse::<u64>() {
            if value > max {
                max = value;
            }
        }
    }
    let next = max + 1;
    format!("r-{next:06}")
}

// ── UTF-16 码元域工具（TS string 索引语义的同构基座）──────────

/** 字符串的 UTF-16 码元长度（TS `.length` 同值）。 */
pub fn utf16_len_units(s: &str) -> usize {
    s.encode_utf16().count()
}

/** 码元域子串全部命中位置（首个起逐个推进；空 needle 恒空集）。 */
fn all_index_of(haystack: &[u16], needle: &[u16]) -> Vec<usize> {
    let mut hits = Vec::new();
    if needle.is_empty() || needle.len() > haystack.len() {
        return hits;
    }
    let mut from = 0usize;
    while from + needle.len() <= haystack.len() {
        let mut matched = true;
        for (offset, unit) in needle.iter().enumerate() {
            if haystack[from + offset] != *unit {
                matched = false;
                break;
            }
        }
        if matched {
            hits.push(from);
        }
        from += 1;
    }
    hits
}

/** 码元域逐码元公共前后缀（TS charCodeAt 逐位比较同构）。 */
fn common_prefix_length(a: &[u16], b: &[u16]) -> usize {
    let limit = a.len().min(b.len());
    let mut i = 0usize;
    while i < limit && a[i] == b[i] {
        i += 1;
    }
    i
}

fn common_suffix_length(a: &[u16], b: &[u16]) -> usize {
    let limit = a.len().min(b.len());
    let mut i = 0usize;
    while i < limit && a[a.len() - 1 - i] == b[b.len() - 1 - i] {
        i += 1;
    }
    i
}

// ── 四级重定位（判定序：exact → shifted → fuzzy → missing）────

/// 锚重定位：对当前正文判定批注锚的新区间（TS `locateAnchor` 同构；
/// 全程在 UTF-16 码元域运算，与 JS string 索引逐值同语义）。
///
/// 1. exact：quote 在正文中出现——anchor.start 在正文范围内时取距它最近
///    的命中（平手取更早者），越界时取首个命中。
/// 2. shifted：quote 不在正文中时，prefix 尾部 / suffix 头部窗口定位
///    最小空隙窗口；窗口与 quote 的公共前后缀之和达到引文长度即命中。
/// 3. fuzzy：quote 头部 FUZZY_HEAD 码元在正文中恰一次命中才命中。
///    **allow_fuzzy=false（批三/1803 模糊重定位可选）时跳过本级直接失锚**。
/// 4. missing：全部失败——回传原区间（呈现「已失锚」，批注不清除）。
pub fn locate_anchor(content: &str, anchor: &AnnotationAnchor) -> AnchorLocation {
    locate_anchor_with(content, anchor, true)
}

/// [`locate_anchor`] 的严格面入口（批三/1803：`allow_fuzzy=false` 跳过模糊级）。
pub fn locate_anchor_with(
    content: &str,
    anchor: &AnnotationAnchor,
    allow_fuzzy: bool,
) -> AnchorLocation {
    let units: Vec<u16> = content.encode_utf16().collect();
    locate_anchor_in_units(&units, anchor, allow_fuzzy)
}

/// [`locate_anchor`] 的码元域内核（0GC/1799 审查轮：批量定位面 [`annotate_view`]
/// 一次 encode 正文后逐条复用——此前循环走公共入口会把正文重 encode N 次，
/// 500 条批注 × 200KB 正文即 N 次全量 Vec 分配）。
fn locate_anchor_in_units(
    units: &[u16],
    anchor: &AnnotationAnchor,
    allow_fuzzy: bool,
) -> AnchorLocation {
    let quote: Vec<u16> = anchor.quote.encode_utf16().collect();
    let anchor_start = anchor.start as usize;
    let missing = || AnchorLocation {
        status: AnchorStatus::Missing,
        start: anchor.start,
        end: anchor.end,
    };
    if quote.is_empty() || quote.len() > units.len() {
        return missing();
    }

    // 1. exact：start 在正文范围内取最近命中，越界取首个。
    let exact_hits = all_index_of(units, &quote);
    if !exact_hits.is_empty() {
        let mut hit = exact_hits[0];
        if anchor_start <= units.len() {
            let mut best = hit.abs_diff(anchor_start);
            for &candidate in &exact_hits {
                let distance = candidate.abs_diff(anchor_start);
                if distance < best {
                    best = distance;
                    hit = candidate;
                }
            }
        }
        let end = hit + quote.len();
        return AnchorLocation {
            status: AnchorStatus::Exact,
            start: hit as u32,
            end: end as u32,
        };
    }

    // 2. shifted：prefix 尾部 + suffix 头部的最小空隙窗口，公共前后缀覆盖引文。
    let prefix_units: Vec<u16> = tail_units(&anchor.prefix, ANCHOR_PREFIX_TAIL);
    let suffix_units: Vec<u16> = head_units(&anchor.suffix, ANCHOR_SUFFIX_HEAD);
    if !prefix_units.is_empty() && !suffix_units.is_empty() {
        let prefix_hits = all_index_of(units, &prefix_units);
        let suffix_hits = all_index_of(units, &suffix_units);
        let mut best_pi = usize::MAX;
        let mut best_si = usize::MAX;
        let mut best_gap = usize::MAX;
        for &pi in &prefix_hits {
            let window_start = pi + prefix_units.len();
            for &si in &suffix_hits {
                if si < window_start {
                    continue;
                }
                let gap = si - window_start;
                if gap < best_gap {
                    best_gap = gap;
                    best_pi = pi;
                    best_si = si;
                }
            }
        }
        if best_pi != usize::MAX {
            let window_start = best_pi + prefix_units.len();
            let window = &units[window_start..best_si];
            // 位移命中两臂：①窗口首尾无缀合空隙（covered 覆盖整条引文）；
            // ②引文首尾各 ≥4 码元仍与窗口两端吻合（长引文中段被改写）。
            let head_hit = common_prefix_length(window, &quote);
            let tail_hit = common_suffix_length(window, &quote);
            if head_hit + tail_hit >= quote.len() || (head_hit >= 4 && tail_hit >= 4) {
                return AnchorLocation {
                    status: AnchorStatus::Shifted,
                    start: window_start as u32,
                    end: best_si as u32,
                };
            }
        }
    }

    // 3. fuzzy：引文头部恰一次命中（最后防线，宁缺勿错；严格面跳过）。
    if !allow_fuzzy {
        return missing();
    }
    let fuzzy_units: Vec<u16> = head_units(&anchor.quote, ANCHOR_FUZZY_HEAD);
    let fuzzy_hits = all_index_of(units, &fuzzy_units);
    if fuzzy_hits.len() == 1 {
        let start = fuzzy_hits[0];
        let end = (start + quote.len()).min(units.len());
        return AnchorLocation {
            status: AnchorStatus::Fuzzy,
            start: start as u32,
            end: end as u32,
        };
    }

    // 4. missing
    missing()
}

/// 码元域取尾部（prefix 尾部 ANCHOR_PREFIX_TAIL 码元；TS slice(-n) 同构）。
fn tail_units(s: &str, take: usize) -> Vec<u16> {
    let units: Vec<u16> = s.encode_utf16().collect();
    let start = units.len().saturating_sub(take);
    units[start..].to_vec()
}

/// 码元域取头部（suffix/quote 头部 n 码元；TS slice(0, n) 同构）。
fn head_units(s: &str, take: usize) -> Vec<u16> {
    let units: Vec<u16> = s.encode_utf16().collect();
    let end = take.min(units.len());
    units[..end].to_vec()
}

/// 读取面视图：逐条重定位 + stale 派生 + stale 计数（TS `annotateView` 同构；
/// options 透传 locate_anchor——批三 strictAnchors 面）。
pub fn annotate_view(
    content: &str,
    file: &AnnotationFile,
    allow_fuzzy: bool,
) -> (Vec<AnnotationView>, usize) {
    let current_hash = crate::utils::editor_draft::editor_baseline_hash(content);
    // 0GC/1799 审查轮：正文一次 encode，N 条批注逐条复用码元域内核
    // （此前每条走 locate_anchor 公共入口 = N 次正文全量 Vec 分配）。
    let units: Vec<u16> = content.encode_utf16().collect();
    let mut stale_count = 0usize;
    let mut items = Vec::with_capacity(file.items.len());
    for item in &file.items {
        let stale = item.based_on_hash != current_hash;
        if stale {
            stale_count += 1;
        }
        let location = locate_anchor_in_units(&units, &item.anchor, allow_fuzzy);
        items.push(AnnotationView {
            item: item.clone(),
            location,
            stale,
        });
    }
    (items, stale_count)
}

/// 校验失败原因（message 与 TS 双端同文；None=通过）。
pub fn validate_annotation_input(
    content: &str,
    quote: &str,
    prefix: &str,
    suffix: &str,
) -> Option<String> {
    let content_units = utf16_len_units(content);
    let quote_units = utf16_len_units(quote);
    let prefix_units = utf16_len_units(prefix);
    let suffix_units = utf16_len_units(suffix);
    if content_units == 0 {
        return Some("annotation content must not be empty".to_string());
    }
    if content_units > MAX_ANNOTATION_CONTENT {
        return Some(format!(
            "annotation content exceeds {MAX_ANNOTATION_CONTENT} code units"
        ));
    }
    if quote_units == 0 {
        return Some("annotation quote must not be empty".to_string());
    }
    if quote_units > MAX_ANNOTATION_QUOTE {
        return Some(format!(
            "annotation quote exceeds {MAX_ANNOTATION_QUOTE} code units"
        ));
    }
    if prefix_units > MAX_ANNOTATION_CONTEXT {
        return Some(format!(
            "annotation prefix exceeds {MAX_ANNOTATION_CONTEXT} code units"
        ));
    }
    if suffix_units > MAX_ANNOTATION_CONTEXT {
        return Some(format!(
            "annotation suffix exceeds {MAX_ANNOTATION_CONTEXT} code units"
        ));
    }
    None
}

/// 回复写入校验（批三/1803；错误消息双端同文；上限同批注内容 2000）。
pub fn validate_annotation_reply_input(content: &str) -> Option<String> {
    let units = utf16_len_units(content);
    if units == 0 {
        return Some("annotation reply must not be empty".to_string());
    }
    if units > MAX_ANNOTATION_CONTENT {
        return Some(format!(
            "annotation reply exceeds {MAX_ANNOTATION_CONTENT} code units"
        ));
    }
    None
}

// ── 批注回收站（R103 批三/1803；R60 惯用形：删除迁入，恢复不覆盖）────

/// 回收站条目：完整批注 + 删除时刻。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationTrashEntry {
    pub item: AnnotationItem,
    pub trashed_at: String,
}

/// 批注回收站边车文件形态。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationTrashFile {
    pub version: u32,
    pub revision: u32,
    pub chapter: u32,
    pub items: Vec<AnnotationTrashEntry>,
}

/// 回收站边车缺省形态（文件不存在/损坏时按空表起步——宽松读）。
pub fn default_trash_file(chapter: u32) -> AnnotationTrashFile {
    AnnotationTrashFile {
        version: 1,
        revision: 0,
        chapter,
        items: Vec::new(),
    }
}

/// 批注回收站边车宽松读：解析失败或形态不符统一兜默认空表
/// （serde 严格形态 + unwrap_or_else 默认；缺 replies 键 serde(default) 补空表）。
pub fn parse_trash_file(text: &str, chapter: u32) -> AnnotationTrashFile {
    serde_json::from_str::<AnnotationTrashFile>(text)
        .unwrap_or_else(|_| default_trash_file(chapter))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// R103 批一/1799 号：锚定四级共享向量（与 TS 测试同读同一份 golden）。
    const VECTORS: &str = include_str!(
        "../../../packages/studio/src/__tests__/golden/annotation-anchor-vectors.json"
    );

    fn parse_anchor(value: &serde_json::Value) -> AnnotationAnchor {
        serde_json::from_value(value.clone()).expect("anchor vector")
    }

    fn expect_loc(value: &serde_json::Value) -> (AnchorStatus, u32, u32) {
        let status = match value["status"].as_str() {
            Some("exact") => AnchorStatus::Exact,
            Some("shifted") => AnchorStatus::Shifted,
            Some("fuzzy") => AnchorStatus::Fuzzy,
            _ => AnchorStatus::Missing,
        };
        (
            status,
            value["start"].as_f64().unwrap_or(0.0) as u32,
            value["end"].as_f64().unwrap_or(0.0) as u32,
        )
    }

    #[test]
    fn locate_anchor_matches_shared_vectors() {
        let vectors: serde_json::Value = serde_json::from_str(VECTORS).unwrap();
        assert_eq!(
            vectors["constants"]["prefixTail"].as_u64(),
            Some(ANCHOR_PREFIX_TAIL as u64)
        );
        assert_eq!(
            vectors["constants"]["suffixHead"].as_u64(),
            Some(ANCHOR_SUFFIX_HEAD as u64)
        );
        assert_eq!(
            vectors["constants"]["fuzzyHead"].as_u64(),
            Some(ANCHOR_FUZZY_HEAD as u64)
        );
        for vector in vectors["locate"].as_array().unwrap() {
            let allow_fuzzy = vector
                .get("allowFuzzy")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(true);
            let location = locate_anchor_with(
                vector["content"].as_str().unwrap(),
                &parse_anchor(&vector["anchor"]),
                allow_fuzzy,
            );
            let (status, start, end) = expect_loc(&vector["expect"]);
            assert_eq!(location.status, status, "case {}", vector["name"]);
            assert_eq!(location.start, start, "case {}", vector["name"]);
            assert_eq!(location.end, end, "case {}", vector["name"]);
        }
    }

    #[test]
    fn annotate_view_matches_shared_vectors() {
        let vectors: serde_json::Value = serde_json::from_str(VECTORS).unwrap();
        let file: AnnotationFile =
            serde_json::from_value(vectors["annotateView"]["file"].clone()).unwrap();
        let content = vectors["annotateView"]["content"].as_str().unwrap();
        let (items, stale_count) = annotate_view(content, &file, true);
        let expect = &vectors["annotateView"]["expect"];
        assert_eq!(stale_count, expect["staleCount"].as_u64().unwrap() as usize);
        for (index, expect_item) in expect["items"].as_array().unwrap().iter().enumerate() {
            let actual = &items[index];
            assert_eq!(actual.item.id, expect_item["id"].as_str().unwrap());
            assert_eq!(actual.stale, expect_item["stale"].as_bool().unwrap());
            let (status, start, end) = expect_loc(&expect_item["location"]);
            assert_eq!(actual.location.status, status);
            assert_eq!(actual.location.start, start);
            assert_eq!(actual.location.end, end);
        }
    }

    #[test]
    fn next_annotation_id_matches_shared_vectors() {
        let vectors: serde_json::Value = serde_json::from_str(VECTORS).unwrap();
        for vector in vectors["nextId"].as_array().unwrap() {
            let items: Vec<AnnotationItem> = vector["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|raw| AnnotationItem {
                    id: raw["id"].as_str().unwrap().to_string(),
                    status: AnnotationStatus::Pending,
                    content: String::new(),
                    anchor: AnnotationAnchor {
                        quote: String::new(),
                        prefix: String::new(),
                        suffix: String::new(),
                        start: 0,
                        end: 0,
                    },
                    based_on_hash: String::new(),
                    created_at: String::new(),
                    resolved_at: None,
                    resolution: None,
                    replies: Vec::new(),
                })
                .collect();
            assert_eq!(
                next_annotation_id(&items),
                vector["expect"].as_str().unwrap(),
                "case {}",
                vector["name"]
            );
        }
    }

    #[test]
    fn next_reply_id_matches_shared_vectors() {
        let vectors: serde_json::Value = serde_json::from_str(VECTORS).unwrap();
        for vector in vectors["nextReplyId"].as_array().unwrap() {
            let replies: Vec<AnnotationReply> = vector["replies"]
                .as_array()
                .unwrap()
                .iter()
                .map(|raw| AnnotationReply {
                    id: raw["id"].as_str().unwrap().to_string(),
                    content: String::new(),
                    created_at: String::new(),
                })
                .collect();
            assert_eq!(
                next_reply_id(&replies),
                vector["expect"].as_str().unwrap(),
                "case {}",
                vector["name"]
            );
        }
    }

    #[test]
    fn file_name_matches_shared_vectors() {
        let vectors: serde_json::Value = serde_json::from_str(VECTORS).unwrap();
        for vector in vectors["fileName"].as_array().unwrap() {
            let chapter = vector["chapter"].as_u64().unwrap() as u32;
            if let Some(name) = vector["expectName"].as_str() {
                if name.contains("annotation-trash") {
                    assert_eq!(annotation_trash_file_name(chapter), name);
                } else {
                    assert_eq!(annotations_file_name(chapter), name);
                }
            }
            if let Some(relative) = vector["expectRelative"].as_str() {
                if relative.contains("annotation-trash") {
                    assert_eq!(annotation_trash_relative_path(chapter), relative);
                } else {
                    assert_eq!(annotations_relative_path(chapter), relative);
                }
            }
        }
    }

    #[test]
    fn replies_form_matches_shared_vectors() {
        let vectors: serde_json::Value = serde_json::from_str(VECTORS).unwrap();
        for vector in vectors["repliesForm"].as_array().unwrap() {
            let name = vector["name"].as_str().unwrap();
            let chapter = vector["chapter"].as_u64().unwrap() as u32;
            // 路由读面同语义：serde 严格形态 + 解析失败兜默认空表
            // （缺 replies 键 serde(default) 补空表）。
            let file: AnnotationFile = serde_json::from_str(vector["text"].as_str().unwrap())
                .unwrap_or_else(|_| AnnotationFile {
                    version: 1,
                    revision: 0,
                    chapter,
                    items: Vec::new(),
                });
            if vector.get("expectFallback").is_some() {
                assert_eq!(file.revision, 0, "case {name} 应兜默认空表");
                assert!(file.items.is_empty(), "case {name} 应兜默认空表");
            } else {
                assert_eq!(
                    file.revision as i64,
                    vector["expectRevision"].as_i64().unwrap_or(0),
                    "case {name}"
                );
                let reply_count = file
                    .items
                    .first()
                    .map(|item| item.replies.len())
                    .unwrap_or(0);
                assert_eq!(
                    reply_count as i64,
                    vector["expectReplyCount"].as_i64().unwrap_or(0),
                    "case {name}"
                );
            }
        }
    }

    #[test]
    fn trash_file_matches_shared_vectors() {
        let vectors: serde_json::Value = serde_json::from_str(VECTORS).unwrap();
        for vector in vectors["trashFile"].as_array().unwrap() {
            let name = vector["name"].as_str().unwrap();
            let chapter = vector["chapter"].as_u64().unwrap() as u32;
            let file = parse_trash_file(vector["text"].as_str().unwrap(), chapter);
            if vector.get("expectFallback").is_some() {
                assert_eq!(
                    serde_json::to_value(&file).unwrap(),
                    serde_json::json!({
                        "version": 1, "revision": 0, "chapter": chapter, "items": [],
                    }),
                    "case {name}"
                );
            } else {
                assert_eq!(
                    serde_json::to_value(&file).unwrap(),
                    vector["expect"],
                    "case {name}"
                );
            }
        }
    }

    #[test]
    fn validate_matches_shared_vectors() {
        let vectors: serde_json::Value = serde_json::from_str(VECTORS).unwrap();
        for vector in vectors["validate"].as_array().unwrap() {
            let input = &vector["input"];
            let message = validate_annotation_input(
                input["content"].as_str().unwrap(),
                input["quote"].as_str().unwrap(),
                input["prefix"].as_str().unwrap(),
                input["suffix"].as_str().unwrap(),
            );
            match vector["expect"].as_str() {
                Some(expected) => assert_eq!(message.as_deref(), Some(expected)),
                None => assert!(message.is_none(), "case {}", vector["name"]),
            }
        }
    }
}
