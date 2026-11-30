//! 脚注解析、字体内嵌钩子与出稿 HTML 结构校验（R96 批三/1743 号）——
//! TS `packages/core/src/state/footnotes.ts` 逐值同构；共享 golden
//! `footnote-vectors.json` 双端同读字节钉。
//!
//! 语法（最小作者面）：
//! - 行内引用：`[^id]`（id 不含空白与 `]`）
//! - 定义行：行首 `[^id]: 内容`
//!
//! 产物结构校验（`validate_outdraft_html`）：不引入重量级外部 PDF 解析依赖
//! （lopdf 未进 Cargo.toml，v15 §3.2 批三「产物校验」收口在出稿 HTML 结构面
//! 以及独立脚本面 qpdf 校验——真 PDF 字节经浏览器/壳打印对话框生成，出稿
//! HTML 完整性是服务端/测试可机械校验的前置护栏）。

use std::collections::{BTreeMap, HashMap};

use serde::{Deserialize, Serialize};

/// 脚注定义（id + 内容）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FootnoteDef {
    pub id: String,
    pub content: String,
}

/// 剥离脚注定义后的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FootnoteExtractResult {
    pub body: String,
    pub defs: Vec<FootnoteDef>,
}

/// 脚注样式（与 TS `FOOTNOTE_CSS` 逐字节同文）。
pub const FOOTNOTE_CSS: &str = "sup.fnref{font-size:.75em}sup.fnref a{text-decoration:none;color:inherit}section.footnotes{font-size:.85em;margin-top:1.5em}section.footnotes hr{border:none;border-top:1px solid #999;margin:0 0 .5em}section.footnotes ol{margin:0;padding-left:1.5em}\n";

/// 解析单行脚注定义（`[^id]: 内容`）；非定义行返回 None。
pub fn parse_footnote_def_line(line: &str) -> Option<FootnoteDef> {
    let rest = line.strip_prefix("[^")?;
    let close = rest.find("]:")?;
    let id = &rest[..close];
    if id.is_empty() || id.chars().any(|c| c.is_whitespace() || c == ']') {
        return None;
    }
    let content = rest[close + 2..].trim().to_string();
    Some(FootnoteDef {
        id: id.to_string(),
        content,
    })
}

/// 从纯文本剥离脚注定义行（尾部多余空行裁剪，与 TS `extractFootnoteDefs` 同语义）。
pub fn extract_footnote_defs(text: &str) -> FootnoteExtractResult {
    let mut defs = Vec::new();
    let mut body_lines = Vec::new();
    for line in text.split('\n') {
        if let Some(def) = parse_footnote_def_line(line) {
            defs.push(def);
        } else {
            body_lines.push(line);
        }
    }
    FootnoteExtractResult {
        body: body_lines.join("\n").trim_end().to_string(),
        defs,
    }
}

/// 收集正文内 `[^id]` 引用（首次出现顺序去重，与 TS `collectFootnoteRefs` 同序）。
pub fn collect_footnote_refs(text: &str) -> Vec<String> {
    let mut seen = Vec::new();
    let bytes = text.as_bytes();
    let mut i = 0;
    while i + 3 < bytes.len() {
        if bytes[i] == b'[' && bytes[i + 1] == b'^' {
            let start = i + 2;
            let mut end = start;
            while end < bytes.len() && bytes[end] != b']' && !bytes[end].is_ascii_whitespace() {
                end += 1;
            }
            if end > start && end < bytes.len() && bytes[end] == b']' {
                let id = &text[start..end];
                if !seen.iter().any(|existing| existing == id) {
                    seen.push(id.to_string());
                }
                i = end + 1;
                continue;
            }
        }
        i += 1;
    }
    seen
}

/// 出稿序号映射：引用首次出现序 1..n；未引用定义按定义顺序追加殿后。
pub fn footnote_numbering(ref_order: &[String], defs: &[FootnoteDef]) -> BTreeMap<String, usize> {
    let mut numbering = BTreeMap::new();
    let mut next = 1usize;
    for id in ref_order {
        if !numbering.contains_key(id) {
            numbering.insert(id.clone(), next);
            next += 1;
        }
    }
    for def in defs {
        if !numbering.contains_key(&def.id) {
            numbering.insert(def.id.clone(), next);
            next += 1;
        }
    }
    numbering
}

/// 行内引用 → 上标链接（在已转义文本上替换 `[^id]`）。
pub fn render_footnote_refs(escaped_text: &str, numbering: &BTreeMap<String, usize>) -> String {
    let mut out = String::with_capacity(escaped_text.len());
    let bytes = escaped_text.as_bytes();
    let mut cursor = 0;
    let mut i = 0;
    while i + 3 < bytes.len() {
        if bytes[i] == b'[' && bytes[i + 1] == b'^' {
            let start = i + 2;
            let mut end = start;
            while end < bytes.len() && bytes[end] != b']' && !bytes[end].is_ascii_whitespace() {
                end += 1;
            }
            if end > start && end < bytes.len() && bytes[end] == b']' {
                let id = &escaped_text[start..end];
                if let Some(&n) = numbering.get(id) {
                    out.push_str(&escaped_text[cursor..i]);
                    out.push_str(&format!(
                        "<sup class=\"fnref\"><a href=\"#fn-{id}\">{n}</a></sup>"
                    ));
                    cursor = end + 1;
                    i = end + 1;
                    continue;
                }
            }
        }
        i += 1;
    }
    out.push_str(&escaped_text[cursor..]);
    out
}

fn escape_html_text(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// 文末脚注区块 HTML（定义正文转义防注入）。
pub fn render_footnotes_section(
    defs: &[FootnoteDef],
    numbering: &BTreeMap<String, usize>,
) -> String {
    if defs.is_empty() {
        return String::new();
    }
    let mut items = String::new();
    for def in defs {
        let n = numbering.get(&def.id).copied().unwrap_or(0);
        let safe = escape_html_text(&def.content);
        items.push_str(&format!("<li id=\"fn-{}\">{n}. {safe}</li>", def.id));
    }
    format!(r#"<section class="footnotes"><hr /><ol>{items}</ol></section>"#)
}

/// 字体内嵌钩子（Noto CJK 候选）：生成 `@font-face` CSS 规则（与 TS 同构）。
pub fn build_font_face_css(family: &str, src_url: &str) -> String {
    let safe_family = family.replace('"', "");
    let safe_src = src_url.replace(')', "");
    format!(r#"@font-face{{font-family:"{safe_family}";src:url({safe_src})}}"#)
}

/// 出稿 HTML 结构校验（R96 批三产物校验前置护栏）：
/// - 非空；
/// - TOC 锚 `href="#ch-N"` 必须有对应章题 `id="ch-N"`；
/// - 脚注引用 `href="#fn-ID"` 必须有对应定义 `id="fn-ID"`。
///
/// 返回问题列表（空 = 完整自洽）。
pub fn validate_outdraft_html(html: &str) -> Vec<String> {
    let mut problems = Vec::new();
    if html.trim().is_empty() {
        problems.push("outdraft HTML is empty".to_string());
        return problems;
    }
    // 收集所有 id="..."
    let mut ids: HashMap<&str, usize> = HashMap::new();
    let mut rest = html;
    while let Some(idx) = rest.find(r#"id=""#) {
        let after = &rest[idx + 4..];
        if let Some(end) = after.find('"') {
            *ids.entry(&after[..end]).or_insert(0) += 1;
            rest = &after[end + 1..];
        } else {
            break;
        }
    }
    // 核所有内部锚 href="#..."
    let mut rest = html;
    while let Some(idx) = rest.find(r##"href="#"##) {
        let after = &rest[idx + 7..];
        if let Some(end) = after.find('"') {
            let target = &after[..end];
            if !ids.contains_key(target) {
                problems.push(format!("dangling anchor target: #{target}"));
            }
            rest = &after[end + 1..];
        } else {
            break;
        }
    }
    problems
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const GOLDEN: &str =
        include_str!("../../../packages/core/src/__tests__/golden/footnote-vectors.json");

    #[test]
    fn golden_locks_footnotes_and_font_face_css() {
        let golden: Value = serde_json::from_str(GOLDEN).expect("valid golden json");
        for vector in golden["vectors"].as_array().expect("vectors") {
            let name = vector["name"].as_str().expect("name");
            let input = vector["input"].as_str().expect("input");
            let extracted = extract_footnote_defs(input);
            assert_eq!(
                extracted.body,
                vector["body"].as_str().unwrap(),
                "body: {name}"
            );
            let expected_defs: Vec<FootnoteDef> =
                serde_json::from_value(vector["defs"].clone()).unwrap();
            assert_eq!(extracted.defs, expected_defs, "defs: {name}");

            let ref_order = collect_footnote_refs(&extracted.body);
            let expected_refs: Vec<String> =
                serde_json::from_value(vector["refOrder"].clone()).unwrap();
            assert_eq!(ref_order, expected_refs, "refOrder: {name}");

            let numbering = footnote_numbering(&ref_order, &extracted.defs);
            let expected_numbering: BTreeMap<String, usize> =
                serde_json::from_value(vector["numbering"].clone()).unwrap();
            assert_eq!(numbering, expected_numbering, "numbering: {name}");

            let rendered = render_footnote_refs(&extracted.body, &numbering);
            assert_eq!(
                rendered,
                vector["renderedBody"].as_str().unwrap(),
                "renderedBody: {name}"
            );

            let section = render_footnotes_section(&extracted.defs, &numbering);
            assert_eq!(
                section,
                vector["section"].as_str().unwrap(),
                "section: {name}"
            );
        }
        assert_eq!(
            golden["footnoteCssCanonical"].as_str().unwrap(),
            FOOTNOTE_CSS,
            "FOOTNOTE_CSS 漂移"
        );
        for vector in golden["fontFaceCssVectors"].as_array().unwrap() {
            assert_eq!(
                build_font_face_css(
                    vector["family"].as_str().unwrap(),
                    vector["src"].as_str().unwrap(),
                ),
                vector["expected"].as_str().unwrap(),
            );
        }
    }

    #[test]
    fn validate_outdraft_html_catches_dangling_anchors_and_empty() {
        assert!(!validate_outdraft_html("   ").is_empty());
        let good = r##"<nav class="toc"><a href="#ch-1">一</a></nav><section><h1 id="ch-1">一</h1><p>文<sup class="fnref"><a href="#fn-1">1</a></sup></p><section class="footnotes"><ol><li id="fn-1">1. 注</li></ol></section></section>"##;
        assert!(validate_outdraft_html(good).is_empty(), "完整锚点应全过");
        let broken_toc =
            r##"<nav class="toc"><a href="#ch-99">缺失章</a></nav><h1 id="ch-1">一</h1>"##;
        let problems = validate_outdraft_html(broken_toc);
        assert_eq!(problems, vec!["dangling anchor target: #ch-99"]);
        let broken_fn = r##"<p><sup class="fnref"><a href="#fn-ghost">1</a></sup></p>"##;
        assert_eq!(
            validate_outdraft_html(broken_fn),
            vec!["dangling anchor target: #fn-ghost"]
        );
    }
}
