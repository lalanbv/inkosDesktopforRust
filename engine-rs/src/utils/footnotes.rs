//! 脚注解析、字体内嵌钩子与出稿 HTML 结构校验（R96 批三/1743 号 + 1744 号加固）——
//! TS `packages/core/src/state/footnotes.ts` 逐值同构；共享 golden
//! `footnote-vectors.json` 双端同读字节钉。
//!
//! 语法（最小作者面）：
//! - 行内引用：`[^id]`（合法 id：非空、不含空白/控制字符与 `[]<>"'&#`）
//! - 定义行：行首 `[^id]: 内容`（重复 id 保留首次定义）
//!
//! 产物结构校验（`validate_outdraft_html`）：不引入重量级外部 PDF 解析依赖
//! （lopdf 未进 Cargo.toml，v15 §3.2 批三「产物校验」收口在出稿 HTML 结构面
//! 以及独立脚本面 qpdf 校验——真 PDF 字节经浏览器/壳打印对话框生成，出稿
//! HTML 完整性是服务端/测试可机械校验的前置护栏）。

use std::collections::{BTreeMap, HashMap, HashSet};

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

/// 脚注样式（与 TS `FOOTNOTE_CSS` 逐字节同文；无默认序标防双编号）。
pub const FOOTNOTE_CSS: &str = "sup.fnref{font-size:.75em}sup.fnref a{text-decoration:none;color:inherit}section.footnotes{font-size:.85em;margin-top:1.5em}section.footnotes hr{border:none;border-top:1px solid #999;margin:0 0 .5em}section.footnotes ol{list-style:none;margin:0;padding-left:1.5em}\n";

/// 合法脚注 ID：非空、不含空白/控制字符与 HTML/锚点保留字符 `[]<>"'&#`（与 TS 同构）。
pub fn is_valid_footnote_id(id: &str) -> bool {
    !id.is_empty()
        && id.chars().all(|c| {
            let code = c as u32;
            let is_ctrl = code <= 0x1f || (0x7f..=0x9f).contains(&code);
            !is_ctrl
                && !c.is_whitespace()
                && !matches!(c, '[' | ']' | '<' | '>' | '"' | '\'' | '&' | '#')
        })
}

/// 解析单行脚注定义（`[^id]: 内容`）；非定义行或非法 id 返回 None。
pub fn parse_footnote_def_line(line: &str) -> Option<FootnoteDef> {
    let clean = line.strip_suffix('\r').unwrap_or(line);
    let rest = clean.strip_prefix("[^")?;
    let close = rest.find("]:")?;
    let id = &rest[..close];
    if !is_valid_footnote_id(id) {
        return None;
    }
    let content = rest[close + 2..].trim().to_string();
    Some(FootnoteDef {
        id: id.to_string(),
        content,
    })
}

/// 从纯文本剥离脚注定义行（兼容 CRLF，尾部多余空行裁剪，重复 id 保留首条，与 TS 同语义）。
pub fn extract_footnote_defs(text: &str) -> FootnoteExtractResult {
    let mut defs = Vec::new();
    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut body_lines = Vec::new();
    for raw_line in text.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if let Some(def) = parse_footnote_def_line(line) {
            if seen_ids.insert(def.id.clone()) {
                defs.push(def);
            }
        } else {
            body_lines.push(line);
        }
    }
    FootnoteExtractResult {
        body: body_lines.join("\n").trim_end().to_string(),
        defs,
    }
}

/// 在 UTF-8 文本中扫描自 `open_idx`（`[` 字节偏移）开始的合法 `[^id]`，返回 `]` 字节偏移。
fn find_footnote_ref_end(text: &str, open_idx: usize) -> Option<usize> {
    let after = text.get(open_idx + 2..)?;
    let rel_close = after.find(']')?;
    let candidate = &after[..rel_close];
    if is_valid_footnote_id(candidate) {
        Some(open_idx + 2 + rel_close)
    } else {
        None
    }
}

/// 收集正文内合法 `[^id]` 引用（首次出现顺序去重，与 TS `collectFootnoteRefs` 同序）。
pub fn collect_footnote_refs(text: &str) -> Vec<String> {
    let mut seen = Vec::new();
    let mut seen_set: HashSet<&str> = HashSet::new();
    let bytes = text.as_bytes();
    let mut i = 0;
    while i + 3 < bytes.len() {
        if bytes[i] == b'[' && bytes[i + 1] == b'^' {
            if let Some(end) = find_footnote_ref_end(text, i) {
                let id = &text[i + 2..end];
                if seen_set.insert(id) {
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

/// 出稿序号映射：只为已定义（存在于 `defs`）的脚注分配序号——引用首次出现序 1..k，
/// 未引用定义按定义顺序追加殿后；未定义引用不进映射（保持字面不产悬空锚）。
pub fn footnote_numbering(ref_order: &[String], defs: &[FootnoteDef]) -> BTreeMap<String, usize> {
    let defined: HashSet<&str> = defs.iter().map(|d| d.id.as_str()).collect();
    let mut numbering = BTreeMap::new();
    let mut next = 1usize;
    for id in ref_order {
        if defined.contains(id.as_str()) && !numbering.contains_key(id) {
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

fn escape_html_text(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

/// 行内引用 → 上标链接（在已转义文本上替换 `[^id]`；支持可选多章前缀防碰撞）。
pub fn render_footnote_refs_with_prefix(
    escaped_text: &str,
    numbering: &BTreeMap<String, usize>,
    id_prefix: &str,
) -> String {
    let safe_prefix = escape_html_text(id_prefix);
    let mut out = String::with_capacity(escaped_text.len());
    let bytes = escaped_text.as_bytes();
    let mut cursor = 0;
    let mut i = 0;
    while i + 3 < bytes.len() {
        if bytes[i] == b'[' && bytes[i + 1] == b'^' {
            if let Some(end) = find_footnote_ref_end(escaped_text, i) {
                let id = &escaped_text[i + 2..end];
                if let Some(&n) = numbering.get(id) {
                    out.push_str(&escaped_text[cursor..i]);
                    let safe_id = escape_html_text(id);
                    out.push_str(&format!(
                        "<sup class=\"fnref\"><a href=\"#fn-{safe_prefix}{safe_id}\">{n}</a></sup>"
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

/// 行内引用 → 上标链接（单章默认无前缀便捷出口）。
pub fn render_footnote_refs(escaped_text: &str, numbering: &BTreeMap<String, usize>) -> String {
    render_footnote_refs_with_prefix(escaped_text, numbering, "")
}

/// 文末脚注区块 HTML（按序号升序排列，支持可选多章前缀；内容与属性转义防 XSS）。
pub fn render_footnotes_section_with_prefix(
    defs: &[FootnoteDef],
    numbering: &BTreeMap<String, usize>,
    id_prefix: &str,
) -> String {
    if defs.is_empty() {
        return String::new();
    }
    let safe_prefix = escape_html_text(id_prefix);
    let mut ordered: Vec<&FootnoteDef> = defs.iter().collect();
    ordered.sort_by_key(|def| numbering.get(&def.id).copied().unwrap_or(usize::MAX));
    let mut items = String::new();
    for def in ordered {
        let n = numbering.get(&def.id).copied().unwrap_or(0);
        let safe_id = escape_html_text(&def.id);
        let safe = escape_html_text(&def.content);
        items.push_str(&format!(
            "<li id=\"fn-{safe_prefix}{safe_id}\">{n}. {safe}</li>"
        ));
    }
    format!(r#"<section class="footnotes"><hr /><ol>{items}</ol></section>"#)
}

/// 文末脚注区块 HTML（单章默认无前缀便捷出口）。
pub fn render_footnotes_section(
    defs: &[FootnoteDef],
    numbering: &BTreeMap<String, usize>,
) -> String {
    render_footnotes_section_with_prefix(defs, numbering, "")
}

/// 字体内嵌钩子（Noto CJK 候选；1744 注入加固）：生成 `@font-face` CSS 规则（与 TS 同构）。
pub fn build_font_face_css(family: &str, src_url: &str) -> String {
    let safe_family: String = family
        .chars()
        .filter(|&c| !matches!(c, '"' | '\\' | '\r' | '\n' | ';' | '{' | '}'))
        .collect();
    let safe_src: String = src_url
        .chars()
        .filter(|&c| {
            !c.is_whitespace()
                && !matches!(
                    c,
                    '(' | ')' | '\'' | '"' | '\\' | '\r' | '\n' | ';' | '{' | '}'
                )
        })
        .collect();
    format!(r#"@font-face{{font-family:"{safe_family}";src:url({safe_src})}}"#)
}

fn is_attr_boundary(html: &str, byte_idx: usize) -> bool {
    if byte_idx == 0 {
        return false;
    }
    matches!(html.as_bytes()[byte_idx - 1], b' ' | b'\t' | b'\n' | b'\r')
}

/// 出稿 HTML 结构校验（R96 批三/1744 补齐重复 ID 检查与属性边界守卫，与 TS 同构）：
/// - 非空；
/// - 禁止重复 `id="..."`（防多章脚注/章锚碰撞）；
/// - 内部锚 `href="#..."` 必须有对应 `id="..."`（TOC 与脚注自洽）。
///
/// 返回问题列表（空 = 完整自洽）。
pub fn validate_outdraft_html(html: &str) -> Vec<String> {
    let mut problems = Vec::new();
    if html.trim().is_empty() {
        problems.push("outdraft HTML is empty".to_string());
        return problems;
    }
    // 收集所有独立属性 id="..."（按属性边界过滤，避免误把 data-testid="..." 当成 id）
    let mut ids: HashMap<&str, usize> = HashMap::new();
    let mut duplicate_reported: HashSet<&str> = HashSet::new();
    let mut pos = 0;
    while let Some(rel) = html[pos..].find(r#"id=""#) {
        let idx = pos + rel;
        if !is_attr_boundary(html, idx) {
            pos = idx + 4;
            continue;
        }
        let after = &html[idx + 4..];
        if let Some(end) = after.find('"') {
            let id = &after[..end];
            let count = ids.entry(id).or_insert(0);
            *count += 1;
            if *count == 2 && duplicate_reported.insert(id) {
                problems.push(format!("duplicate id: {id}"));
            }
            pos = idx + 4 + end + 1;
        } else {
            break;
        }
    }
    // 核所有独立属性内部锚 href="#..."
    let mut pos = 0;
    while let Some(rel) = html[pos..].find(r##"href="#"##) {
        let idx = pos + rel;
        if !is_attr_boundary(html, idx) {
            pos = idx + 7;
            continue;
        }
        let after = &html[idx + 7..];
        if let Some(end) = after.find('"') {
            let target = &after[..end];
            if !ids.contains_key(target) {
                problems.push(format!("dangling anchor target: #{target}"));
            }
            pos = idx + 7 + end + 1;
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
        for vector in golden["prefixedVectors"].as_array().unwrap() {
            let name = vector["name"].as_str().unwrap();
            let prefix = vector["prefix"].as_str().unwrap();
            let input = vector["input"].as_str().unwrap();
            let extracted = extract_footnote_defs(input);
            let ref_order = collect_footnote_refs(&extracted.body);
            let numbering = footnote_numbering(&ref_order, &extracted.defs);
            assert_eq!(
                render_footnote_refs_with_prefix(&extracted.body, &numbering, prefix),
                vector["renderedBody"].as_str().unwrap(),
                "prefixed renderedBody: {name}"
            );
            assert_eq!(
                render_footnotes_section_with_prefix(&extracted.defs, &numbering, prefix),
                vector["section"].as_str().unwrap(),
                "prefixed section: {name}"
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
        for vector in golden["validateVectors"].as_array().unwrap() {
            let name = vector["name"].as_str().unwrap();
            let html = vector["html"].as_str().unwrap();
            let expected: Vec<String> = serde_json::from_value(vector["problems"].clone()).unwrap();
            assert_eq!(validate_outdraft_html(html), expected, "validate: {name}");
        }
    }

    #[test]
    fn validate_outdraft_html_catches_dangling_anchors_duplicates_and_empty() {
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
        // Unicode 全角空格（\u{3000}）非法 id 跨端同判
        assert!(collect_footnote_refs("正文[^a\u{3000}b]").is_empty());
    }
}
