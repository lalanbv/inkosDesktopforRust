//! 出稿令牌与 @page CSS 生成（R96 批一/1740 号）——TS
//! `core/state/typography.ts` 的 `ExportDraftTokens`/`buildPageCss` 逐值
//! 同构；共享 golden `typography-tokens.json`（exportDraftTokens/
//! pageCssCanonical 段）双端同读字节钉定。
//!
//! 消费面：批二出稿清单接口（章序列与卷结构的页眉文本源）；本批一先落
//! 生成器与字节钉定（与 TS 腿同一 canonical）。

use serde::{Deserialize, Serialize};

/// 出稿令牌（与 TS ExportDraftTokens 同键面）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExportDraftTokens {
    /// 开本（Paged.js @page size；A5 阅读出稿常用开本）
    #[serde(rename = "pageSize")]
    pub page_size: String,
    /// 页边距（页码/页眉落页边距盒）
    pub margin: String,
    /// 页眉模板（{chapter} 占位=当前章题）
    #[serde(rename = "headerTemplate")]
    pub header_template: String,
    /// 章首页隐藏页眉
    #[serde(rename = "hideHeaderOnChapterStart")]
    pub hide_header_on_chapter_start: bool,
    /// 孤行阈值
    pub widows: u32,
    /// 寡行阈值
    pub orphans: u32,
}

/// 生产令牌（与 TS EXPORT_DRAFT_TOKENS 同值）。String 分配需运行时——
/// LazyLock static（OnceLock 同族；const fn 不允许 to_string）。
pub static EXPORT_DRAFT_TOKENS: std::sync::LazyLock<ExportDraftTokens> =
    std::sync::LazyLock::new(|| ExportDraftTokens {
        page_size: "A5".to_string(),
        margin: "18mm 15mm".to_string(),
        header_template: "{chapter}".to_string(),
        hide_header_on_chapter_start: true,
        widows: 2,
        orphans: 2,
    });

fn format_css_string_literal(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '\r' | '\n' => {}
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            other => out.push(other),
        }
    }
    out.push('"');
    out
}

/// 将页眉模板编译为 CSS Paged Media `content` 表达式（与 TS `formatHeaderTemplateContent`
/// 逐字节同构：`{chapter}` → 无引号 `string(chapter-title)`，静态片段转义加引号）。
fn format_header_template_content(template: &str) -> String {
    let mut tokens: Vec<String> = Vec::new();
    let mut parts = template.split("{chapter}").peekable();
    while let Some(part) = parts.next() {
        if !part.is_empty() {
            tokens.push(format_css_string_literal(part));
        }
        if parts.peek().is_some() {
            tokens.push("string(chapter-title)".to_string());
        }
    }
    if tokens.is_empty() {
        "\"\"".to_string()
    } else {
        tokens.join(" ")
    }
}

/// 出稿 @page CSS 生成（1744 号修正 Paged Media 语法与命名页绑定；与 TS
/// `buildPageCss` 逐字节同构——输出字节==共享 pageCssCanonical，漂移即红）。
pub fn build_page_css(t: &ExportDraftTokens) -> String {
    let header_content = format_header_template_content(&t.header_template);
    let header_rule = if t.hide_header_on_chapter_start {
        ".chapter-start{page:chapter-start}@page chapter-start{@top-center{content:none}}"
    } else {
        ""
    };
    format!(
        "@page{{size:{size};margin:{margin};@top-center{{content:{header}}};@bottom-center{{content:counter(page)}}}}{header_rule}p{{widows:{widows};orphans:{orphans}}}\n",
        size = t.page_size,
        margin = t.margin,
        header = header_content,
        header_rule = header_rule,
        widows = t.widows,
        orphans = t.orphans,
    )
}

// ── 出稿清单（R96 批二/1741 号）——双腿同构（TS buildExportDraftManifest）──

/// TOC 页码回填 CSS（与 TS `TOC_CSS` 逐字节同文；Paged.js target-counter）。
pub const TOC_CSS: &str = "nav.toc{break-after:page}nav.toc a{text-decoration:none;color:inherit}nav.toc a::after{content:target-counter(attr(href url),page)}\n";

/// 卷组（投影输出）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ManifestVolumeGroup {
    #[serde(rename = "volumeId")]
    pub volume_id: Option<String>,
    pub title: Option<String>,
    pub chapters: Vec<ManifestChapterEntry>,
}

/// 卷组内章条目（number+title）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ManifestChapterEntry {
    pub number: u32,
    pub title: String,
}

/// 出稿清单（键面与 TS ExportDraftManifest 对齐）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExportDraftManifest {
    #[serde(rename = "bookTitle")]
    pub book_title: String,
    pub volumes: Vec<ManifestVolumeGroup>,
}

/// 出稿清单生成：组织语义单源复用 `state::volumes::project_volume_groups`
/// （输入=引擎 ChapterMeta/BookVolume），章题由输入元数据映射回填（与 TS
/// buildExportDraftManifest 同构）。
pub fn build_export_draft_manifest(
    book_title: &str,
    chapters: &[crate::models::chapter::ChapterMeta],
    volumes: &[crate::models::book::BookVolume],
) -> ExportDraftManifest {
    let groups = crate::state::volumes::project_volume_groups(volumes, chapters);
    let title_by_number: std::collections::HashMap<u32, &str> = chapters
        .iter()
        .map(|c| (c.number, c.title.as_str()))
        .collect();
    ExportDraftManifest {
        book_title: book_title.to_string(),
        volumes: groups
            .iter()
            .map(|group| ManifestVolumeGroup {
                volume_id: group.volume_id.clone(),
                title: group.title.clone(),
                chapters: group
                    .chapters
                    .iter()
                    .map(|&number| ManifestChapterEntry {
                        number,
                        title: title_by_number
                            .get(&number)
                            .map(|s| s.to_string())
                            .unwrap_or_default(),
                    })
                    .collect(),
            })
            .collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const GOLDEN: &str =
        include_str!("../../../packages/core/src/__tests__/golden/typography-tokens.json");

    #[test]
    fn golden_locks_export_draft_tokens_and_page_css_bytes() {
        let golden: Value = serde_json::from_str(GOLDEN).expect("valid golden json");
        let tokens: ExportDraftTokens =
            serde_json::from_value(golden["exportDraftTokens"].clone()).expect("tokens");
        assert_eq!(tokens, *EXPORT_DRAFT_TOKENS, "出稿令牌与生产常量漂移");
        let canonical = golden["pageCssCanonical"].as_str().expect("canonical");
        assert_eq!(
            build_page_css(&EXPORT_DRAFT_TOKENS),
            canonical,
            "pageCss 字节漂移（Rust 生成器 vs 共享 canonical）"
        );
        assert_eq!(build_page_css(&tokens), canonical, "golden 令牌再生成漂移");
        assert!(
            canonical.contains("@top-center{content:string(chapter-title)}"),
            "页眉必须是无引号 string(chapter-title)"
        );
        assert!(
            canonical.contains(".chapter-start{page:chapter-start}@page chapter-start"),
            "章首页必须绑定命名页"
        );
        // 与 TS 自定义模板/转义/空模板逐字节同构
        let mut custom = EXPORT_DRAFT_TOKENS.clone();
        custom.header_template = "卷一 \"甲\" \\ {chapter} · 校稿".to_string();
        custom.hide_header_on_chapter_start = false;
        let custom_css = build_page_css(&custom);
        assert!(custom_css
            .contains(r#"@top-center{content:"卷一 \"甲\" \\ " string(chapter-title) " · 校稿"}"#));
        assert!(!custom_css.contains("chapter-start"));
        custom.header_template.clear();
        assert!(build_page_css(&custom).contains(r#"@top-center{content:""}"#));
    }

    /// R96 批二/1741 号：出稿清单 golden——夹具输入（ChapterMeta/BookVolume
    /// 真源形态，生成器只消费 number/title/volume_id）→
    /// build_export_draft_manifest → 期望清单逐格（卷序/默认卷殿后/组内章
    /// 升序/章题回填）；TOC CSS==canonical（双端同读）。
    #[test]
    fn golden_locks_export_manifest() {
        const MANIFEST_GOLDEN: &str = include_str!(
            "../../../packages/core/src/__tests__/golden/export-manifest-vectors.json"
        );
        let golden: Value = serde_json::from_str(MANIFEST_GOLDEN).expect("valid golden json");
        let inputs: Vec<crate::models::chapter::ChapterMeta> = golden["inputChapters"]
            .as_array()
            .expect("inputChapters")
            .iter()
            .map(|c| crate::models::chapter::ChapterMeta {
                number: c["number"].as_u64().expect("number") as u32,
                title: c["title"].as_str().expect("title").to_string(),
                status: crate::models::chapter::ChapterStatus::Approved,
                word_count: 0,
                created_at: "2026-11-30T00:00:00Z".to_string(),
                updated_at: "2026-11-30T00:00:00Z".to_string(),
                audit_issues: Vec::new(),
                length_warnings: Vec::new(),
                volume_id: c["volumeId"].as_str().map(str::to_string),
                review_note: None,
                detection_score: None,
                detection_provider: None,
                detected_at: None,
                length_telemetry: None,
                token_usage: None,
            })
            .collect();
        let volumes: Vec<crate::models::book::BookVolume> =
            serde_json::from_value(golden["inputVolumes"].clone()).expect("inputVolumes");
        let manifest = build_export_draft_manifest(
            golden["bookTitle"].as_str().expect("bookTitle"),
            &inputs,
            &volumes,
        );
        let manifest_value = serde_json::to_value(&manifest).expect("serialize");
        assert_eq!(
            manifest_value, golden["expectedManifest"],
            "出稿清单漂移（Rust vs 共享 golden）"
        );
        assert_eq!(
            golden["tocCssCanonical"].as_str().expect("toc canonical"),
            TOC_CSS,
            "TOC CSS 字节漂移"
        );
    }
}
