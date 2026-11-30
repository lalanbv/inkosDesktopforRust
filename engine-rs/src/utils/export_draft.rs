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

/// 出稿 @page CSS 生成（与 TS buildPageCss 同构——输出字节==共享
/// pageCssCanonical，漂移即红）。
pub fn build_page_css(t: &ExportDraftTokens) -> String {
    let header = t
        .header_template
        .replace("{chapter}", "string(content(chapter-title))");
    let header_rule = if t.hide_header_on_chapter_start {
        "@page chapter-start{@top-center{content:none}}"
    } else {
        ""
    };
    format!(
        "@page{{size:{size};margin:{margin};@top-center{{content:\"{header}\"}};@bottom-center{{content:counter(page)}}}}{header_rule}p{{widows:{widows};orphans:{orphans}}}\n",
        size = t.page_size,
        margin = t.margin,
        header = header,
        header_rule = header_rule,
        widows = t.widows,
        orphans = t.orphans,
    )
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
    }
}
