//! R72/1715 批一：排版令牌单源 engine-rs 侧 freshness——与 core
//! `__tests__/typography.test.ts` 读同一份共享 golden 转输件
//! `typography-tokens.json`。钉两面：①生产常量 `EPUB_STYLE_CSS`==canonical
//! 字节（常量漂移即红即修）；②同模板生成器（与 core buildEpubStyleCss 同款）
//! 从 tokens 生成==canonical（模板漂移即红）。令牌面本身（JSON tokens 段
//! ==TS 真源）在 core freshness 侧钉定；消费面（print.css/index.css）由
//! studio typography-tokens.test.ts 值钉定。

const TOKENS: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../packages/core/src/__tests__/golden/typography-tokens.json"
));

use inkos_engine::interaction::export_artifact::EPUB_STYLE_CSS;

/// 与 core buildEpubStyleCss 同款模板（字节=canonical；漂移即红）。
fn build_epub_style_css(tokens: &serde_json::Value) -> String {
    let font_family_body = tokens["fontFamilyBody"].as_str().expect("fontFamilyBody");
    let line_height = tokens["lineHeight"].as_f64().expect("lineHeight");
    let paragraph_indent = tokens["paragraphIndent"].as_str().expect("paragraphIndent");
    let paragraph_spacing = tokens["paragraphSpacing"]
        .as_str()
        .expect("paragraphSpacing");
    let headings = tokens["headings"]
        .as_array()
        .expect("headings array")
        .iter()
        .map(|h| {
            format!(
                "h{level}{{font-size:{font_size};margin:{margin}}}",
                level = h["level"].as_u64().expect("heading level"),
                font_size = h["fontSize"].as_str().expect("heading fontSize"),
                margin = h["margin"].as_str().expect("heading margin"),
            )
        })
        .collect::<String>();
    format!(
        "body{{font-family:{font_family_body};line-height:{line_height}}}\
         p{{text-indent:{paragraph_indent};margin:0 0 {paragraph_spacing} 0}}\
         {headings}\n"
    )
}

#[test]
fn epub_style_css_matches_shared_typography_tokens() {
    let file: serde_json::Value = serde_json::from_str(TOKENS).expect("tokens json parses");
    let tokens = &file["tokens"];
    assert_eq!(
        tokens["headings"].as_array().map(Vec::len),
        Some(3),
        "EPUB 模板恰消费 h1–h3 三级（增级须两腿模板与 canonical 同步）"
    );
    assert!(
        tokens["readingFontSize"]
            .as_u64()
            .is_some_and(|v| (12..=32).contains(&v)),
        "R72 批二：readingFontSize 令牌须在合理像素范围"
    );
    assert!(
        tokens["readingPageWidth"]
            .as_u64()
            .is_some_and(|v| (480..=1200).contains(&v)),
        "R72 批二：readingPageWidth 令牌须在合理像素范围"
    );
    let canonical = file["epubStyleCssCanonical"]
        .as_str()
        .expect("epubStyleCssCanonical");
    assert_eq!(
        EPUB_STYLE_CSS, canonical,
        "Rust EPUB_STYLE_CSS==共享 canonical 字节（1711 常量漂移即红）"
    );
    assert_eq!(
        build_epub_style_css(tokens),
        canonical,
        "同模板生成==canonical（Rust 侧模板漂移即红）"
    );
}
