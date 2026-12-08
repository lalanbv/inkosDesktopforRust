//! R118（1812 号）：书名候选纯函数——提示词转义、双语结构化提示构建与双层解析
//! （JSON 结构化提取 + 逐行回退 + 规范化去重 + Unicode 标量值长度上限）。
//!
//! 与 `packages/core/src/utils/title-candidates.ts` 逐值同构，共享 golden
//! `packages/core/src/__tests__/golden/title-candidates-vectors.json` 双端锁死。
//!
//! 0GC 设计要点：
//! - `escape_for_prompt` 无转义字符快速路径返回 `Cow::Borrowed`（零堆分配）
//! - `truncate_code_points` 基于 `char_indices().nth(n)` 返回原切片（零中间 `Vec<char>`）
//! - `parse_title_candidates` 预留 `limit` 容量，达上限即早退

use std::borrow::Cow;
use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const DEFAULT_TITLE_CANDIDATE_COUNT: usize = 10;
pub const MAX_TITLE_CANDIDATE_COUNT: usize = 20;
pub const MAX_TITLE_LENGTH: usize = 40;
pub const MAX_POSITIONING_LENGTH: usize = 120;
pub const MAX_PREMISE_PROMPT_LENGTH: usize = 2000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TitleCandidate {
    pub title: String,
    pub positioning: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TitleCandidatesPromptInput<'a> {
    pub premise: &'a str,
    pub genre_label: Option<&'a str>,
    pub count: usize,
    pub language: &'a str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TitleCandidatesPrompt {
    pub system: &'static str,
    pub user: String,
}

/// 校验题材 ID 不含路径分隔符、NUL 或上级跳转，防止拼接盘路径越界。
pub fn is_safe_genre_id(genre_id: &str) -> bool {
    let trimmed = genre_id.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains('\0') {
        return false;
    }
    if trimmed.contains("..") {
        return false;
    }
    true
}

/// 按 Unicode 标量值截断，零堆分配。
fn truncate_code_points(raw: &str, max_chars: usize) -> &str {
    if max_chars == 0 {
        return "";
    }
    match raw.char_indices().nth(max_chars) {
        Some((idx, _)) => &raw[..idx],
        None => raw,
    }
}

/// 入提示前转义（施工图 v18 §3.3 风险对策）：
/// 对反斜杠、引号、花括号做确定性转义，空白控制符折为单空格、其余控制符剥离。
/// 无待转义字节时零堆分配直返 `Cow::Borrowed`。
pub fn escape_for_prompt(raw: &str) -> Cow<'_, str> {
    let needs_escape = raw
        .bytes()
        .any(|b| b < 0x20 || matches!(b, 0x7f | b'\\' | b'"' | b'\'' | b'{' | b'}'));
    if !needs_escape {
        return Cow::Borrowed(raw);
    }

    let mut out = String::with_capacity(raw.len() + 8);
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push(' ');
            }
            '\n' | '\t' => out.push(' '),
            c if (c as u32) < 0x20 || c == '\x7f' => {}
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\'' => out.push_str("\\'"),
            '{' => out.push_str("\\{"),
            '}' => out.push_str("\\}"),
            c => out.push(c),
        }
    }
    Cow::Owned(out)
}

const SYSTEM_PROMPT_ZH: &str = concat!(
    "你是网文与出版图书的书名策划编辑。\n",
    "根据故事前提与题材，给出风格各异、有吸引力的候选书名，并为每个书名配一句定位。\n",
    "只输出一个合法的 JSON 对象，不要输出任何额外说明或正文：\n",
    "{\"candidates\":[{\"title\":\"简洁书名\",\"positioning\":\"一句核心定位与卖点\"}]}\n",
    "规则：\n",
    "- 所有书名不得重复，简洁醒目（不超过 40 字），不带书名号或外层引号。\n",
    "- 每句定位为一句简明卖点说明（不超过 120 字）。\n",
    "- 书名与定位均使用中文，贴合所给题材气质。"
);

const SYSTEM_PROMPT_EN: &str = concat!(
    "You are a commercial fiction title strategist.\n",
    "Generate distinct, compelling book title candidates with a one-sentence positioning hook for each.\n",
    "Output ONLY a valid JSON object matching this exact schema (no markdown explanation, no extra text):\n",
    "{\"candidates\":[{\"title\":\"Concise Book Title\",\"positioning\":\"One-sentence market positioning and hook.\"}]}\n",
    "Rules:\n",
    "- Every title must be unique, concise (at most 40 characters), and free of surrounding quotes or brackets.\n",
    "- Every positioning must be a single clear sentence (at most 120 characters).\n",
    "- Match the requested language and genre tone."
);

/// 构建双语书名候选提示词。
/// 系统段保持静态 `&'static str`（零堆分配，且保护 R80 提示缓存前缀稳定性）。
pub fn build_title_candidates_prompt(
    input: TitleCandidatesPromptInput<'_>,
) -> TitleCandidatesPrompt {
    let clamped_count = input.count.clamp(1, MAX_TITLE_CANDIDATE_COUNT);
    let safe_premise = escape_for_prompt(truncate_code_points(
        input.premise.trim(),
        MAX_PREMISE_PROMPT_LENGTH,
    ));
    let raw_genre = input.genre_label.map(str::trim).unwrap_or("");
    let safe_genre = if raw_genre.is_empty() {
        Cow::Borrowed("")
    } else {
        escape_for_prompt(truncate_code_points(raw_genre, 80))
    };

    if input.language == "en" {
        let mut user = String::with_capacity(96 + safe_genre.len() + safe_premise.len());
        use std::fmt::Write as _;
        let _ = write!(
            user,
            "Generate {clamped_count} book title candidates for the following story."
        );
        if !safe_genre.is_empty() {
            user.push_str("\nGenre: ");
            user.push_str(&safe_genre);
        }
        user.push_str("\nPremise: ");
        user.push_str(&safe_premise);
        return TitleCandidatesPrompt {
            system: SYSTEM_PROMPT_EN,
            user,
        };
    }

    let mut user = String::with_capacity(96 + safe_genre.len() + safe_premise.len());
    use std::fmt::Write as _;
    let _ = write!(
        user,
        "请为以下故事生成 {clamped_count} 个候选书名与对应的一句定位。"
    );
    if !safe_genre.is_empty() {
        user.push_str("\n题材：");
        user.push_str(&safe_genre);
    }
    user.push_str("\n故事前提：");
    user.push_str(&safe_premise);
    TitleCandidatesPrompt {
        system: SYSTEM_PROMPT_ZH,
        user,
    }
}

const WRAP_PAIRS: [(&str, &str); 11] = [
    ("**", "**"),
    ("*", "*"),
    ("《", "》"),
    ("〈", "〉"),
    ("「", "」"),
    ("『", "』"),
    ("【", "】"),
    ("“", "”"),
    ("‘", "’"),
    ("\"", "\""),
    ("'", "'"),
];

const POSITIONING_QUOTE_PAIRS: [(&str, &str); 2] = [("\"", "\""), ("“", "”")];

fn collapse_whitespace(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for (idx, part) in raw.split_whitespace().enumerate() {
        if idx > 0 {
            out.push(' ');
        }
        out.push_str(part);
    }
    out
}

fn strip_wrapping_pairs(raw: &str) -> &str {
    let mut current = raw;
    loop {
        let mut changed = false;
        for &(open, close) in &WRAP_PAIRS {
            if current.len() > open.len() + close.len()
                && current.starts_with(open)
                && current.ends_with(close)
            {
                let inner = current[open.len()..current.len() - close.len()].trim();
                if !inner.is_empty() {
                    current = inner;
                    changed = true;
                    break;
                }
            }
        }
        if !changed {
            break;
        }
    }
    current
}

fn clean_title(raw: &str) -> Option<String> {
    let collapsed = collapse_whitespace(raw);
    if collapsed.is_empty() {
        return None;
    }
    let unwrapped = strip_wrapping_pairs(&collapsed);
    let capped = truncate_code_points(unwrapped, MAX_TITLE_LENGTH).trim();
    if capped.is_empty() {
        None
    } else {
        Some(capped.to_string())
    }
}

fn clean_positioning(raw: &str) -> String {
    let collapsed = collapse_whitespace(raw);
    let mut current = collapsed.as_str();
    for &(open, close) in &POSITIONING_QUOTE_PAIRS {
        if current.len() > open.len() + close.len()
            && current.starts_with(open)
            && current.ends_with(close)
        {
            let inner = current[open.len()..current.len() - close.len()].trim();
            if !inner.is_empty() {
                current = inner;
                break;
            }
        }
    }
    truncate_code_points(current, MAX_POSITIONING_LENGTH)
        .trim()
        .to_string()
}

fn is_dedup_skip_punct(ch: char) -> bool {
    matches!(
        ch,
        '《' | '》'
            | '〈'
            | '〉'
            | '「'
            | '」'
            | '『'
            | '』'
            | '【'
            | '】'
            | '"'
            | '\''
            | '“'
            | '”'
            | '‘'
            | '’'
            | '.'
            | ','
            | '!'
            | '?'
            | ';'
            | ':'
            | '('
            | ')'
            | '['
            | ']'
            | '{'
            | '}'
            | '—'
            | '–'
            | '-'
            | '·'
            | '•'
            | '、'
            | '，'
            | '。'
            | '！'
            | '？'
            | '；'
            | '：'
            | '（'
            | '）'
    )
}

fn dedup_key(title: &str) -> String {
    let mut out = String::with_capacity(title.len());
    for ch in title.chars() {
        if ch.is_whitespace() || is_dedup_skip_punct(ch) {
            continue;
        }
        out.push(ch.to_ascii_lowercase());
    }
    out
}

fn push_candidate(
    out: &mut Vec<TitleCandidate>,
    seen: &mut HashSet<String>,
    raw_title: &str,
    raw_positioning: &str,
    limit: usize,
) -> bool {
    if out.len() >= limit {
        return false;
    }
    let Some(title) = clean_title(raw_title) else {
        return false;
    };
    let key = dedup_key(&title);
    if !key.is_empty() && !seen.insert(key) {
        return false;
    }
    out.push(TitleCandidate {
        title,
        positioning: clean_positioning(raw_positioning),
    });
    true
}

fn extract_fenced_block(raw: &str) -> Option<&str> {
    let start = raw.find("```")?;
    let after_start = &raw[start + 3..];
    let nl = after_start.find('\n')?;
    let body = &after_start[nl + 1..];
    let end = body.find("```")?;
    let inner = body[..end].trim();
    if inner.is_empty() {
        None
    } else {
        Some(inner)
    }
}

fn extract_delimited_slice(raw: &str, open: char, close: char) -> Option<&str> {
    let start = raw.find(open)?;
    let end = raw.rfind(close)?;
    if end <= start {
        return None;
    }
    Some(&raw[start..=end])
}

fn parse_json_value(raw: &str) -> Option<Value> {
    let mut attempts: [&str; 4] = [""; 4];
    let mut len = 0usize;

    if let Some(fenced) = extract_fenced_block(raw) {
        attempts[len] = fenced;
        len += 1;
    }
    let trimmed = raw.trim();
    if !trimmed.is_empty() {
        attempts[len] = trimmed;
        len += 1;
    }

    let obj_start = raw.find('{');
    let arr_start = raw.find('[');
    let first_obj = match (obj_start, arr_start) {
        (Some(o), Some(a)) => o < a,
        (Some(_), None) => true,
        _ => false,
    };
    let obj_slice = extract_delimited_slice(raw, '{', '}');
    let arr_slice = extract_delimited_slice(raw, '[', ']');
    let ordered = if first_obj {
        [obj_slice, arr_slice]
    } else {
        [arr_slice, obj_slice]
    };
    for slice in ordered.into_iter().flatten() {
        if len < attempts.len() {
            attempts[len] = slice;
            len += 1;
        }
    }

    for snippet in &attempts[..len] {
        if let Ok(value) = serde_json::from_str::<Value>(snippet) {
            return Some(value);
        }
    }
    None
}

fn parse_from_json(raw: &str, limit: usize) -> Vec<TitleCandidate> {
    let Some(parsed) = parse_json_value(raw) else {
        return Vec::new();
    };
    let items: Option<&[Value]> = match &parsed {
        Value::Array(arr) => Some(arr.as_slice()),
        Value::Object(map) => map
            .get("candidates")
            .and_then(Value::as_array)
            .or_else(|| map.get("titles").and_then(Value::as_array))
            .or_else(|| map.get("items").and_then(Value::as_array))
            .map(Vec::as_slice),
        _ => None,
    };
    let Some(items) = items else {
        return Vec::new();
    };

    let mut out = Vec::with_capacity(limit.min(items.len()));
    let mut seen = HashSet::with_capacity(limit.min(items.len()));
    for entry in items {
        if out.len() >= limit {
            break;
        }
        match entry {
            Value::String(s) => {
                push_candidate(&mut out, &mut seen, s, "", limit);
            }
            Value::Object(obj) => {
                let raw_title = obj
                    .get("title")
                    .and_then(Value::as_str)
                    .or_else(|| obj.get("name").and_then(Value::as_str))
                    .unwrap_or("");
                let raw_pos = obj
                    .get("positioning")
                    .and_then(Value::as_str)
                    .or_else(|| obj.get("tagline").and_then(Value::as_str))
                    .or_else(|| obj.get("hook").and_then(Value::as_str))
                    .or_else(|| obj.get("description").and_then(Value::as_str))
                    .or_else(|| obj.get("reason").and_then(Value::as_str))
                    .unwrap_or("");
                push_candidate(&mut out, &mut seen, raw_title, raw_pos, limit);
            }
            _ => {}
        }
    }
    out
}

fn is_json_noise_line(line: &str) -> bool {
    if line
        .chars()
        .all(|c| c.is_whitespace() || matches!(c, '{' | '}' | '[' | ']' | ',' | ':'))
    {
        return true;
    }
    if line.starts_with('"') && (line.ends_with('[') || line.ends_with('{')) {
        return true;
    }
    false
}

fn strip_list_prefix(line: &str) -> &str {
    // 括号编号：(1) / （1） / [1]
    if let Some(after_open) = line
        .strip_prefix('(')
        .or_else(|| line.strip_prefix('（'))
        .or_else(|| line.strip_prefix('['))
    {
        let digits = after_open
            .bytes()
            .take_while(|b| b.is_ascii_digit())
            .count();
        if (1..=3).contains(&digits) {
            let after_num = &after_open[digits..];
            if let Some(rest) = after_num
                .strip_prefix(')')
                .or_else(|| after_num.strip_prefix('）'))
                .or_else(|| after_num.strip_prefix(']'))
            {
                return rest.trim_start();
            }
        }
    }
    // 数字序号：1. / 1、 / 1) / 1） / 1]（不伤及 "1984纪元" 等数字开头书名）
    let digits = line.bytes().take_while(|b| b.is_ascii_digit()).count();
    if (1..=3).contains(&digits) {
        let after_num = &line[digits..];
        if let Some(rest) = after_num
            .strip_prefix('.')
            .or_else(|| after_num.strip_prefix('、'))
            .or_else(|| after_num.strip_prefix(')'))
            .or_else(|| after_num.strip_prefix('）'))
            .or_else(|| after_num.strip_prefix(']'))
        {
            return rest.trim_start();
        }
    }
    // 列表符号："- " / "* " 须后跟空白（不伤及 "**书名**"）；"•" / "·" 任意后缀均可
    if let Some(rest) = line.strip_prefix('-').or_else(|| line.strip_prefix('*')) {
        let trimmed = rest.trim_start();
        if trimmed.len() < rest.len() {
            return trimmed;
        }
    }
    if let Some(rest) = line.strip_prefix('•').or_else(|| line.strip_prefix('·')) {
        return rest.trim_start();
    }
    line
}

const LINE_SEPARATORS: [&str; 10] = [
    " —— ", "——", " — ", "—", " - ", " – ", " | ", "｜", "：", ": ",
];

fn split_title_and_positioning(line: &str) -> (&str, &str) {
    for sep in LINE_SEPARATORS {
        if let Some(idx) = line.find(sep) {
            if idx > 0 {
                let left = line[..idx].trim();
                if !left.is_empty() {
                    return (left, line[idx + sep.len()..].trim());
                }
            }
        }
    }
    (line, "")
}

fn parse_from_lines(raw: &str, limit: usize) -> Vec<TitleCandidate> {
    let mut out = Vec::with_capacity(limit);
    let mut seen = HashSet::with_capacity(limit);
    for raw_line in raw.lines() {
        if out.len() >= limit {
            break;
        }
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with("```") || is_json_noise_line(line) {
            continue;
        }
        let stripped = strip_list_prefix(line).trim();
        if stripped.is_empty() {
            continue;
        }
        let (raw_title, raw_pos) = split_title_and_positioning(stripped);
        push_candidate(&mut out, &mut seen, raw_title, raw_pos, limit);
    }
    out
}

/// 解析模型输出为去重、限长、限数的书名候选列表：
/// 优先解析结构化 JSON（含围栏与顶层数组），失败或空结果时自动退化到逐行解析。
pub fn parse_title_candidates(raw: &str, max_count: usize) -> Vec<TitleCandidate> {
    let limit = max_count.min(MAX_TITLE_CANDIDATE_COUNT);
    if limit == 0 || raw.trim().is_empty() {
        return Vec::new();
    }
    let from_json = parse_from_json(raw, limit);
    if !from_json.is_empty() {
        return from_json;
    }
    parse_from_lines(raw, limit)
}

#[cfg(test)]
mod tests {
    use super::*;

    const GOLDEN_RAW: &str =
        include_str!("../../../packages/core/src/__tests__/golden/title-candidates-vectors.json");

    #[test]
    fn golden_vectors_match_ts_exact() {
        let doc: Value = serde_json::from_str(GOLDEN_RAW).expect("valid golden json");

        let constants = &doc["constants"];
        assert_eq!(
            constants["defaultCount"].as_u64(),
            Some(DEFAULT_TITLE_CANDIDATE_COUNT as u64)
        );
        assert_eq!(
            constants["maxCount"].as_u64(),
            Some(MAX_TITLE_CANDIDATE_COUNT as u64)
        );
        assert_eq!(
            constants["maxTitleLength"].as_u64(),
            Some(MAX_TITLE_LENGTH as u64)
        );
        assert_eq!(
            constants["maxPositioningLength"].as_u64(),
            Some(MAX_POSITIONING_LENGTH as u64)
        );
        assert_eq!(
            constants["maxPremisePromptLength"].as_u64(),
            Some(MAX_PREMISE_PROMPT_LENGTH as u64)
        );

        for vec in doc["escapeVectors"].as_array().unwrap() {
            let name = vec["name"].as_str().unwrap();
            let input = vec["input"].as_str().unwrap();
            let expected = vec["expected"].as_str().unwrap();
            let got = escape_for_prompt(input);
            assert_eq!(got.as_ref(), expected, "escape vector {name}");
            if expected == input {
                assert!(
                    matches!(got, Cow::Borrowed(_)),
                    "escape vector {name} should be zero-alloc Borrowed"
                );
            }
        }

        for vec in doc["promptVectors"].as_array().unwrap() {
            let name = vec["name"].as_str().unwrap();
            let inp = &vec["input"];
            let built = build_title_candidates_prompt(TitleCandidatesPromptInput {
                premise: inp["premise"].as_str().unwrap(),
                genre_label: inp.get("genreLabel").and_then(Value::as_str),
                count: inp["count"].as_u64().unwrap() as usize,
                language: inp["language"].as_str().unwrap(),
            });
            for needle in vec["expectedUserContains"].as_array().unwrap() {
                let s = needle.as_str().unwrap();
                assert!(
                    built.user.contains(s),
                    "prompt {name} user missing {s:?}: {}",
                    built.user
                );
            }
            if let Some(not_list) = vec.get("expectedUserNotContains").and_then(Value::as_array) {
                for needle in not_list {
                    let s = needle.as_str().unwrap();
                    assert!(
                        !built.user.contains(s),
                        "prompt {name} user should not contain {s:?}"
                    );
                }
            }
            for needle in vec["expectedSystemContains"].as_array().unwrap() {
                let s = needle.as_str().unwrap();
                assert!(
                    built.system.contains(s),
                    "prompt {name} system missing {s:?}"
                );
            }
            for needle in vec["expectedSystemNotContains"].as_array().unwrap() {
                let s = needle.as_str().unwrap();
                assert!(
                    !built.system.contains(s),
                    "prompt {name} system must stay static without {s:?}"
                );
            }
        }

        for vec in doc["parseVectors"].as_array().unwrap() {
            let name = vec["name"].as_str().unwrap();
            let max_count = vec["maxCount"].as_u64().unwrap() as usize;
            let raw = vec["raw"].as_str().unwrap();
            let expected: Vec<TitleCandidate> =
                serde_json::from_value(vec["expected"].clone()).unwrap();
            let got = parse_title_candidates(raw, max_count);
            assert_eq!(got, expected, "parse vector {name}");
        }
    }

    #[test]
    fn is_safe_genre_id_rejects_traversal() {
        assert!(is_safe_genre_id("xuanhuan"));
        assert!(is_safe_genre_id("sci-fi_01"));
        assert!(!is_safe_genre_id(""));
        assert!(!is_safe_genre_id("   "));
        assert!(!is_safe_genre_id("../secret"));
        assert!(!is_safe_genre_id("a/b"));
        assert!(!is_safe_genre_id("a\\b"));
        assert!(!is_safe_genre_id("a\0b"));
    }
}
