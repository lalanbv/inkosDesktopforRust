//! R20 系列正典共享（389 号契约批，四轮 P0）。
//!
//! TS 真源：`packages/core/src/utils/series-canon.ts`；golden 唯一事实源：
//! `packages/core/src/__tests__/golden/series-canon-vectors.json`（差分测试
//! `tests/golden_series_canon_diff.rs` 读同一文件）。
//!
//! 跨书正典层（Sudowrite Series Folders 对标）：`.inkos/series/{seriesId}.json`
//! 同系列多书消费；book 同名条目覆盖 series 条目（覆盖即省略）。
//! 截断/计数与 TS 逐字一致（码元 = chars；禁 locale 感知排序）。

use crate::utils::entity_codex::{
    first_chapter_from_value, json_integer_of, CodexMatch, EntityCodexCard,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const SERIES_CANON_VERSION: i64 = 1;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeriesCanonFile {
    pub version: i64,
    pub series_id: String,
    pub entries: Vec<EntityCodexCard>,
}

/// seriesId 规范：snake_case slug（禁空格/连字符/路径段，≤64 码元）。
pub fn is_valid_series_id(series_id: &str) -> bool {
    let len = series_id.chars().count();
    (1..=64).contains(&len)
        && series_id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

const SERIES_LIMITS_NAME: usize = 80;
const SERIES_LIMITS_ALIASES: usize = 10;
const SERIES_LIMITS_ALIAS: usize = 60;
const CODEX_LIMITS_SUMMARY: usize = 300;
const CODEX_LIMITS_FACTS: usize = 10;
const CODEX_LIMITS_FACT: usize = 200;
const CODEX_LIMITS_RELATIONSHIPS: usize = 10;
const CODEX_LIMITS_RELATIONSHIP_NOTE: usize = 200;

fn clamp_text(value: &str, max_chars: usize) -> String {
    if value.chars().count() > max_chars {
        value.chars().take(max_chars).collect()
    } else {
        value.to_string()
    }
}

fn clamp_string_list(raw: Option<&Vec<Value>>, max_items: usize, max_chars: usize) -> Vec<String> {
    raw.map(|items| {
        items
            .iter()
            .filter_map(|item| item.as_str())
            .map(|item| item.trim().to_string())
            .filter(|item| !item.is_empty())
            .take(max_items)
            .map(|item| clamp_text(&item, max_chars))
            .collect()
    })
    .unwrap_or_default()
}

fn is_valid_kind(kind: &str) -> bool {
    matches!(kind, "person" | "place" | "faction" | "item" | "other")
}

/// 条目校验（非法跳过/字段截断）；kind 非法兜底 other（对齐名册解析）。
fn sanitize_entry(raw: &Value) -> Option<EntityCodexCard> {
    let record = raw.as_object()?;
    let name = record
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if name.is_empty() {
        return None;
    }
    let name = clamp_text(&name, SERIES_LIMITS_NAME);
    let aliases = clamp_string_list(
        record.get("aliases").and_then(Value::as_array),
        SERIES_LIMITS_ALIASES,
        SERIES_LIMITS_ALIAS,
    );
    let kind_raw = record
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let kind = if is_valid_kind(kind_raw) {
        kind_raw.to_string()
    } else {
        "other".to_string()
    };
    let summary = clamp_text(
        record.get("summary").and_then(Value::as_str).unwrap_or(""),
        CODEX_LIMITS_SUMMARY,
    );
    let facts = clamp_string_list(
        record.get("facts").and_then(Value::as_array),
        CODEX_LIMITS_FACTS,
        CODEX_LIMITS_FACT,
    );
    let relationships: Vec<crate::utils::entity_codex::CodexRelationship> = record
        .get("relationships")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|relation| {
                    // R107/1826 号：单条关系的宽容解析单源（立场键随投影携带，
                    // 闭集外摘除）；系列面额外要求 target 非空白并截断 note。
                    let mut parsed = crate::utils::entity_codex::relationship_from_value(relation)?;
                    parsed.target = parsed.target.trim().to_string();
                    if parsed.target.is_empty() {
                        return None;
                    }
                    parsed.note = clamp_text(&parsed.note, CODEX_LIMITS_RELATIONSHIP_NOTE);
                    Some(parsed)
                })
                .take(CODEX_LIMITS_RELATIONSHIPS)
                .collect()
        })
        .unwrap_or_default();
    // R107/1826 号：整数读法与实体卡读面共用（TS `Number.isInteger` 口径——
    // `"firstChapter": 2.0` 在 JS 里就是 2，此前裸 `as_i64` 把它丢了）。
    let first_chapter = record
        .get("firstChapter")
        .and_then(first_chapter_from_value);
    // R112 批二/1842 号：书域圈定（可选键；trim/去空/≤16 项×≤64 码元，保序）。
    // 缺省/空表/非字符串列表=系列全书适用（与 TS sanitizeEntry 同构）。
    const SERIES_BOOKS_LIMIT_ITEMS: usize = 16;
    const SERIES_BOOKS_LIMIT_ID: usize = 64;
    let books = record.get("books").and_then(Value::as_array).map(|items| {
        items
            .iter()
            .filter_map(|book| book.as_str())
            .map(|book| book.trim().to_string())
            .filter(|book| !book.is_empty())
            .take(SERIES_BOOKS_LIMIT_ITEMS)
            .map(|book| clamp_text(&book, SERIES_BOOKS_LIMIT_ID))
            .collect::<Vec<_>>()
    });
    let books = books.filter(|books| !books.is_empty());
    Some(EntityCodexCard {
        name,
        aliases,
        kind,
        summary,
        facts,
        relationships,
        first_chapter,
        books,
    })
}

/// 解析系列正典文件（version/seriesId 整包校验；坏条目跳过；name 码点序）。
pub fn parse_series_canon_file(raw: &Value) -> Option<SeriesCanonFile> {
    let record = raw.as_object()?;
    // 版本号的整数读法同 TS（`record.version !== 1`：`1.0` 放行）。
    if record.get("version").and_then(json_integer_of) != Some(SERIES_CANON_VERSION) {
        return None;
    }
    let series_id = record.get("seriesId").and_then(Value::as_str)?;
    if !is_valid_series_id(series_id) {
        return None;
    }
    let entries_raw = record.get("entries").and_then(Value::as_array)?;
    let mut entries: Vec<EntityCodexCard> = entries_raw.iter().filter_map(sanitize_entry).collect();
    entries.sort_by(|a, b| a.name.cmp(&b.name));
    Some(SeriesCanonFile {
        version: SERIES_CANON_VERSION,
        series_id: series_id.to_string(),
        entries,
    })
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexLayerMerge {
    /// 书内卡片（原样返回，顺序不变）。
    pub book: Vec<EntityCodexCard>,
    /// 幸存 series 条目（同名被 book 覆盖剔除后，name 码点序）。
    pub series: Vec<EntityCodexCard>,
}

/// 双层合并：book 同名条目覆盖 series 条目（覆盖即省略，非交织）。
pub fn merge_codex_layers(
    book_cards: &[EntityCodexCard],
    series_entries: &[EntityCodexCard],
) -> CodexLayerMerge {
    let mut series: Vec<EntityCodexCard> = series_entries
        .iter()
        .filter(|entry| !book_cards.iter().any(|card| card.name == entry.name))
        .cloned()
        .collect();
    series.sort_by(|a, b| a.name.cmp(&b.name));
    CodexLayerMerge {
        book: book_cards.to_vec(),
        series,
    }
}

const SERIES_EXCERPT_MAX: usize = 400;

/// 注入渲染：幸存条目命中 → 「## 系列实体卡」块（无命中返回 None）。
pub fn render_series_codex_block(
    matches: &[CodexMatch],
    language: crate::utils::language::WritingLanguage,
) -> Option<String> {
    if matches.is_empty() {
        return None;
    }
    let is_en = language == crate::utils::language::WritingLanguage::En;
    let sections: Vec<String> = matches
        .iter()
        .map(|codex_match| {
            let card = &codex_match.card;
            let mut lines = Vec::new();
            if card.aliases.is_empty() {
                lines.push(format!("### {}", card.name));
            } else {
                lines.push(format!("### {}（{}）", card.name, card.aliases.join("、")));
            }
            if !card.summary.is_empty() {
                if card.summary.chars().count() > SERIES_EXCERPT_MAX {
                    let clipped: String = card.summary.chars().take(SERIES_EXCERPT_MAX).collect();
                    lines.push(format!("{clipped}…"));
                } else {
                    lines.push(card.summary.clone());
                }
            }
            if !card.facts.is_empty() {
                lines.push(if is_en {
                    "Canon facts:".to_string()
                } else {
                    "正典事实：".to_string()
                });
                for fact in &card.facts {
                    lines.push(format!("- {fact}"));
                }
            }
            if !card.relationships.is_empty() {
                lines.push(if is_en {
                    "Relationships:".to_string()
                } else {
                    "关系：".to_string()
                });
                for relation in &card.relationships {
                    lines.push(format!(
                        "- {}{}: {}",
                        relation.target,
                        crate::utils::entity_codex::relationship_kind_suffix(relation.kind, is_en),
                        relation.note
                    ));
                }
            }
            lines.join("\n")
        })
        .collect();
    let header = if is_en {
        "## Series entity cards (cross-book canon — follow canon facts)"
    } else {
        "## 系列实体卡（跨书正典——遵循正典事实）"
    };
    let mut parts = vec![header.to_string()];
    parts.extend(sections);
    Some(parts.join("\n"))
}

/// 读系列正典文件（缺失/解析失败 → None，调用方兜底空文件）。
pub fn load_series_canon(
    project_root: &std::path::Path,
    series_id: &str,
) -> Option<SeriesCanonFile> {
    let raw = std::fs::read_to_string(
        project_root
            .join(".inkos")
            .join("series")
            .join(format!("{series_id}.json")),
    )
    .ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    parse_series_canon_file(&value)
}

/// 写系列正典文件（目录自动创建；共享助手原子替换，对齐 221 号纪律）。
pub fn save_series_canon(
    project_root: &std::path::Path,
    file: &SeriesCanonFile,
) -> std::io::Result<()> {
    let dir = project_root.join(".inkos").join("series");
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(format!("{}.json", file.series_id));
    let body = serde_json::to_string_pretty(file)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;
    // 779 号：手搓固定名 tmp+rename 收敛到共享助手（唯一临时名 + sync_all）。
    crate::utils::atomic_file_set::write_file_atomic_sync(&path, body.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 1826 号：JSON 数值的 `x.0` 记法在 JS 里就是整数（TS 腿 `1.0 === 1`、
    /// `Number.isInteger(2.0)` 为真），serde_json 却读成 f64、裸 `as_i64` 拒收。
    /// 共享 golden 表达不了这一条（JS 写盘会把 `2.0` 规范成 `2`），故以字面量
    /// 钉在 Rust 腿：version 与 firstChapter 两处都走 `json_integer_of`。
    #[test]
    fn fraction_notation_numbers_read_like_js_integers() {
        let parsed = parse_series_canon_file(
            &serde_json::from_str(
                r#"{"version":1.0,"seriesId":"wu_dong","entries":[
                    {"name":"林动","firstChapter":2.0},
                    {"name":"林啸","firstChapter":0.0},
                    {"name":"绫清竹","firstChapter":2.5},
                    {"name":"青阳镇","firstChapter":-1.0},
                    {"name":"应默存","firstChapter":"3"}
                ]}"#,
            )
            .unwrap(),
        )
        .expect("version 1.0 须与 TS 同样放行");
        let first_chapter_of = |name: &str| {
            parsed
                .entries
                .iter()
                .find(|entry| entry.name == name)
                .and_then(|entry| entry.first_chapter)
        };
        assert_eq!(first_chapter_of("林动"), Some(2), "2.0 即整数 2");
        assert_eq!(first_chapter_of("林啸"), Some(0), "0.0 即整数 0");
        assert_eq!(first_chapter_of("绫清竹"), None, "小数不是登记章");
        assert_eq!(first_chapter_of("青阳镇"), None, "负数不是登记章");
        assert_eq!(first_chapter_of("应默存"), None, "字符串不是登记章");

        for rejected in [
            r#"{"version":1.5,"seriesId":"wu_dong","entries":[]}"#,
            r#"{"version":"1","seriesId":"wu_dong","entries":[]}"#,
        ] {
            let raw: Value = serde_json::from_str(rejected).unwrap();
            assert!(
                parse_series_canon_file(&raw).is_none(),
                "version 须拒收：{rejected}"
            );
        }
    }
}
