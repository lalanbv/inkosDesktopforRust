//! R10 实体卡 Codex 化（375 号契约批，三轮 P0）。
//!
//! TS 真源：`packages/core/src/utils/entity-codex.ts`；golden 唯一事实源：
//! `packages/core/src/__tests__/golden/entity-codex-vectors.json`（差分测试
//! `tests/golden_entity_codex_diff.rs` 读同一文件）。
//!
//! 实体卡 = 名册条目的视图扩展（同源派生，非第二真相源）：身份字段
//! （name/aliases/kind）以名册为准，卡片仅承载 summary/facts/relationships
//! 作者扩展。命中计数/排序与 TS 逐字一致（禁 locale 感知排序）。
//!
//! R107/1826 号（人物关系图谱批一）：关系边是三元组（对方、立场、短描述）——
//! `CodexRelationship.kind` 可选立场闭集；`build_relationship_graph` 把实体卡的
//! 关系字段派生成图谱投影（节点 / 有向边 / 邻接矩阵 / 按登记章过滤）；图谱是
//! **派生投影**，不建第二真相源。`merge_codex_view` 是读面单源（GET codex 与
//! TS 同一规则：文件卡 + 名册派生卡合并、`firstChapter` 自名册 registeredAt
//! 派生/补齐）。

use std::collections::{HashMap, HashSet};

use serde::Deserialize;
use serde_json::Value;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexRosterEntity {
    #[serde(default)]
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default = "default_kind")]
    pub kind: String,
    #[serde(default)]
    pub registered_at: i64,
}

fn default_kind() -> String {
    "other".to_string()
}

/// 关系立场闭集（TS `RelationshipKind` 1:1 镜像）。语义：**对方相对本卡人物**的
/// 关系立场——「师长」= 对方是本卡人物的师长/上级，「属从」= 对方是本卡人物的
/// 属从/下级；其余四类对称。缺 = 未标注。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RelationshipKind {
    Kin,
    Ally,
    Hostile,
    Romantic,
    Superior,
    Subordinate,
}

/// 闭集基数（全集数组与对拍断言的单一来源；TS `RELATIONSHIP_KIND_IDS.length`）。
pub const RELATIONSHIP_KIND_COUNT: usize = 6;

pub const RELATIONSHIP_KIND_IDS: [RelationshipKind; RELATIONSHIP_KIND_COUNT] = [
    RelationshipKind::Kin,
    RelationshipKind::Ally,
    RelationshipKind::Hostile,
    RelationshipKind::Romantic,
    RelationshipKind::Superior,
    RelationshipKind::Subordinate,
];

/// 规范 id（落盘形态；与 serde `rename_all = "lowercase"` 同值）。
pub fn relationship_kind_id(kind: RelationshipKind) -> &'static str {
    match kind {
        RelationshipKind::Kin => "kin",
        RelationshipKind::Ally => "ally",
        RelationshipKind::Hostile => "hostile",
        RelationshipKind::Romantic => "romantic",
        RelationshipKind::Superior => "superior",
        RelationshipKind::Subordinate => "subordinate",
    }
}

/// 任意文本 → 规范立场：id 精确匹配（trim + 小写化）；闭集外 → None（不臆测归类）。
pub fn normalize_relationship_kind(raw: &str) -> Option<RelationshipKind> {
    let key = raw.trim().to_lowercase();
    RELATIONSHIP_KIND_IDS
        .into_iter()
        .find(|kind| relationship_kind_id(*kind) == key)
}

/// 双语展示标签（注入渲染；`language == "en"` 取英文，否则中文）。
pub fn relationship_kind_label(kind: RelationshipKind, language: &str) -> &'static str {
    let is_en = language == "en";
    match kind {
        RelationshipKind::Kin => {
            if is_en {
                "Kin"
            } else {
                "亲族"
            }
        }
        RelationshipKind::Ally => {
            if is_en {
                "Ally"
            } else {
                "同盟"
            }
        }
        RelationshipKind::Hostile => {
            if is_en {
                "Hostile"
            } else {
                "敌对"
            }
        }
        RelationshipKind::Romantic => {
            if is_en {
                "Romantic"
            } else {
                "情缘"
            }
        }
        RelationshipKind::Superior => {
            if is_en {
                "Superior"
            } else {
                "师长"
            }
        }
        RelationshipKind::Subordinate => {
            if is_en {
                "Subordinate"
            } else {
                "属从"
            }
        }
    }
}

/// 注入渲染用的立场后缀：zh `（敌对）`、en ` (Hostile)`；未标注返回空串
/// （存量逐字节零回归）。
pub fn relationship_kind_suffix(kind: Option<RelationshipKind>, is_en: bool) -> String {
    match kind {
        None => String::new(),
        Some(kind) if is_en => format!(" ({})", relationship_kind_label(kind, "en")),
        Some(kind) => format!("（{}）", relationship_kind_label(kind, "zh")),
    }
}

/// 立场键宽容读：闭集外的字符串 / 非字符串 / null → None（只摘这一个键，不拒收
/// 所在的关系，更不拒收整张卡）。
fn deserialize_relationship_kind_lenient<'de, D>(
    deserializer: D,
) -> Result<Option<RelationshipKind>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<Value>::deserialize(deserializer)?;
    Ok(raw
        .as_ref()
        .and_then(Value::as_str)
        .and_then(normalize_relationship_kind))
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexRelationship {
    pub target: String,
    /// 缺省 ""（TS `normalizeCodexCards` 同构：缺 note 的关系保留，只补空串）。
    #[serde(default)]
    pub note: String,
    /// R107/1826 号：立场闭集（可选；缺 = 未标注）。
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_relationship_kind_lenient"
    )]
    pub kind: Option<RelationshipKind>,
}

/// 单条关系的宽容解析（TS `normalizeCodexRelationshipFields` 的对应物）：非对象 /
/// target 非字符串 → None（**只跳过这一条**）；note 缺/非串补 ""；kind 闭集外摘除。
pub(crate) fn relationship_from_value(item: &Value) -> Option<CodexRelationship> {
    let record = item.as_object()?;
    let target = record.get("target").and_then(Value::as_str)?;
    Some(CodexRelationship {
        target: target.to_string(),
        note: record
            .get("note")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        kind: record
            .get("kind")
            .and_then(Value::as_str)
            .and_then(normalize_relationship_kind),
    })
}

/// 关系列表宽容读：非数组 → 空；逐条解析，坏条目跳过。1826 号前这里是 derive
/// 严格读——一条关系缺 note 即整卡反序列化失败，composer 的 `filter_map(.ok())`
/// 把整张卡（全部事实与关系）静默丢出注入。
fn deserialize_relationships_lenient<'de, D>(
    deserializer: D,
) -> Result<Vec<CodexRelationship>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Value::deserialize(deserializer)?;
    Ok(raw
        .as_array()
        .map(|items| items.iter().filter_map(relationship_from_value).collect())
        .unwrap_or_default())
}

/// JSON 数值的整数读法（JS 口径：`2.0 === 2`）——serde_json 把 `2.0` 读成 f64、
/// `as_i64` 会拒收，故整数 f64 也收；小数/非数/越界 → None。
pub(crate) fn json_integer_of(value: &Value) -> Option<i64> {
    value.as_i64().or_else(|| {
        value.as_f64().and_then(|number| {
            (number.fract() == 0.0 && number >= i64::MIN as f64 && number <= i64::MAX as f64)
                .then_some(number as i64)
        })
    })
}

/// `firstChapter` 单值宽容读：非负整数才算已知（TS `Number.isInteger(v) && v >= 0`
/// 口径）。实体卡读面与系列条目校验面共用（1826 号：系列面此前走裸 `as_i64`，
/// `"firstChapter": 2.0` 在两腿一个保留一个丢）。
pub(crate) fn first_chapter_from_value(value: &Value) -> Option<i64> {
    json_integer_of(value).filter(|chapter| *chapter >= 0)
}

/// 登记章宽容读：只摘这一个键，不拒收整张卡。
fn deserialize_first_chapter_lenient<'de, D>(deserializer: D) -> Result<Option<i64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<Value>::deserialize(deserializer)?;
    Ok(raw.as_ref().and_then(first_chapter_from_value))
}

/// 卡名是**卡级**边界：非字符串或空串 → 整卡拒收（TS `normalizeCodexCards`：
/// `typeof raw.name !== "string" || raw.name.length === 0` 即跳过）。拒收是给调用方
/// 的 `filter_map(|raw| from_value(raw).ok())` 用的——`name: String` 的 derive 严格读
/// 只拒收「缺 name / 非字符串」，空串名卡照常进注入面而 TS 腿照常丢
/// （1826 号 golden 差分钓出）。纯空白名保留（TS 只看长度）。
fn deserialize_card_name<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Value::deserialize(deserializer)?;
    match raw.as_str() {
        Some(name) if !name.is_empty() => Ok(name.to_string()),
        _ => Err(serde::de::Error::custom(
            "entity codex card requires a non-empty string name",
        )),
    }
}

/// 标量字符串宽容读：非字符串 → ""（TS `normalizeCodexCards` 同构）。
fn deserialize_string_lenient<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Value::deserialize(deserializer)?
        .as_str()
        .unwrap_or("")
        .to_string())
}

/// 字符串列表宽容读：非数组 → 空；数组内只收字符串元素（TS `Array.isArray` +
/// `filter(typeof === "string")` 同构）。
fn deserialize_string_list_lenient<'de, D>(deserializer: D) -> Result<Vec<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Value::deserialize(deserializer)?;
    Ok(raw
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default())
}

/// 实体类别宽容读：非字符串 → other（缺字段的缺省值同由 `default_kind` 给出）。
fn deserialize_kind_lenient<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Value::deserialize(deserializer)?
        .as_str()
        .unwrap_or("other")
        .to_string())
}

/// 1826 号前 `EntityCodexCard` 的 `#[serde(default)]` 只兜「缺字段」不兜「类型错」：
/// 手改的 `entity_codex.json` 里任一字段类型不符（`"facts": "一段话"`、缺 note 的
/// 关系、`"kind": 7`……），整张卡在 composer 的 `filter_map(.ok())` 处静默掉出注入，
/// 而 TS 腿照常归一化读入。现在全字段宽容读——**只丢坏字段，不丢整卡**，与 TS
/// `normalizeCodexCards` 逐字段同构；唯一的卡级边界是卡名（见 `deserialize_card_name`）。
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityCodexCard {
    #[serde(deserialize_with = "deserialize_card_name")]
    pub name: String,
    #[serde(default, deserialize_with = "deserialize_string_list_lenient")]
    pub aliases: Vec<String>,
    #[serde(
        default = "default_kind",
        deserialize_with = "deserialize_kind_lenient"
    )]
    pub kind: String,
    #[serde(default, deserialize_with = "deserialize_string_lenient")]
    pub summary: String,
    #[serde(default, deserialize_with = "deserialize_string_list_lenient")]
    pub facts: Vec<String>,
    #[serde(default, deserialize_with = "deserialize_relationships_lenient")]
    pub relationships: Vec<CodexRelationship>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_first_chapter_lenient"
    )]
    pub first_chapter: Option<i64>,
    /// R112 批二/1842 号：书域圈定（可选；仅系列正典条目消费——绑定的书 id 列
    /// 表，在列表内的书注入、圈外的书记 book-mismatch 关闭观测）。书内文件卡与
    /// 名册派生卡不写本键（缺省=系列全书适用，存量零回归）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub books: Option<Vec<String>>,
}

/// 名册 → 卡片视图（同源派生）：summary/facts 置空，按 name 码点序排序
/// （`&str` 字节序 = 码点序）。R107/1826 号：`first_chapter` 自名册 registered_at
/// 派生（≥ 1 才算已知；0 = 名册手写缺省 = 未知）。
pub fn derive_codex_cards(roster: &[CodexRosterEntity]) -> Vec<EntityCodexCard> {
    let mut cards: Vec<EntityCodexCard> = roster
        .iter()
        .map(|entity| EntityCodexCard {
            name: entity.name.clone(),
            aliases: entity.aliases.clone(),
            kind: entity.kind.clone(),
            summary: String::new(),
            facts: Vec::new(),
            relationships: Vec::new(),
            first_chapter: (entity.registered_at >= 1).then_some(entity.registered_at),
            books: None,
        })
        .collect();
    cards.sort_by(|a, b| a.name.cmp(&b.name));
    cards
}

const CODEX_LIMITS_SUMMARY: usize = 300;
const CODEX_LIMITS_FACTS: usize = 10;
const CODEX_LIMITS_FACT: usize = 200;
const CODEX_LIMITS_RELATIONSHIPS: usize = 10;
const CODEX_LIMITS_RELATIONSHIP_NOTE: usize = 200;

fn clamp_list(items: &[String], max_items: usize, max_chars: usize) -> Vec<String> {
    items
        .iter()
        .map(|item| item.trim().to_string())
        .filter(|item| !item.is_empty())
        .take(max_items)
        .map(|item| {
            if item.chars().count() > max_chars {
                item.chars().take(max_chars).collect()
            } else {
                item
            }
        })
        .collect()
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexRevision {
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub facts: Option<Vec<String>>,
    #[serde(default)]
    pub relationships: Option<Vec<CodexRelationship>>,
}

/// 卡片修订：以名册同源卡为底座合并作者扩展（summary/facts/relationships）。
pub fn revise_codex_card(base: &EntityCodexCard, revision: &CodexRevision) -> EntityCodexCard {
    let summary = revision
        .summary
        .clone()
        .unwrap_or_else(|| base.summary.clone());
    let summary = if summary.chars().count() > CODEX_LIMITS_SUMMARY {
        summary.chars().take(CODEX_LIMITS_SUMMARY).collect()
    } else {
        summary
    };
    EntityCodexCard {
        name: base.name.clone(),
        aliases: base.aliases.clone(),
        kind: base.kind.clone(),
        summary,
        facts: clamp_list(
            revision.facts.as_ref().unwrap_or(&base.facts),
            CODEX_LIMITS_FACTS,
            CODEX_LIMITS_FACT,
        ),
        relationships: {
            let relationships = revision
                .relationships
                .as_ref()
                .unwrap_or(&base.relationships);
            relationships
                .iter()
                .take(CODEX_LIMITS_RELATIONSHIPS)
                .map(|relation| CodexRelationship {
                    target: relation.target.clone(),
                    // R107/1826 号：显式投影携带立场键（读后回写防丢键）。
                    kind: relation.kind,
                    note: {
                        let note = if relation.note.chars().count() > CODEX_LIMITS_RELATIONSHIP_NOTE
                        {
                            relation
                                .note
                                .chars()
                                .take(CODEX_LIMITS_RELATIONSHIP_NOTE)
                                .collect()
                        } else {
                            relation.note.clone()
                        };
                        note
                    },
                })
                .collect()
        },
        first_chapter: base.first_chapter,
        // 书域圈定不是作者可修订面（系列条目专属），修订投影原样保留底卡值。
        books: base.books.clone(),
    }
}

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexMatch {
    pub card: EntityCodexCard,
    /// 命中次数（name 与 alias 合并计）。
    pub hits: i64,
}

/// 场景命中：text 含 name 或任一 alias 的卡片（0 命中不返回）。
pub fn match_codex_cards(text: &str, cards: &[EntityCodexCard]) -> Vec<CodexMatch> {
    let mut matches: Vec<CodexMatch> = Vec::new();
    for card in cards {
        let mut hits: i64 = 0;
        for term in std::iter::once(&card.name).chain(card.aliases.iter()) {
            if term.is_empty() {
                continue;
            }
            let term_chars = term.chars().count().max(1);
            let mut from = 0usize;
            let char_len = text.chars().count();
            while from <= char_len {
                let hay: String = text.chars().skip(from).collect();
                match hay.find(term.as_str()) {
                    Some(relative) => {
                        hits += 1;
                        from += hay[..relative].chars().count() + term_chars;
                    }
                    None => break,
                }
            }
        }
        if hits > 0 {
            matches.push(CodexMatch {
                card: card.clone(),
                hits,
            });
        }
    }
    matches.sort_by(|a, b| {
        b.hits
            .cmp(&a.hits)
            .then_with(|| a.card.name.cmp(&b.card.name))
    });
    matches
}

const CODEX_EXCERPT_MAX: usize = 400;

/// 注入渲染：命中卡片 → 「## 实体卡」块（无命中返回 None）。
pub fn render_codex_block(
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
                if card.summary.chars().count() > CODEX_EXCERPT_MAX {
                    let clipped: String = card.summary.chars().take(CODEX_EXCERPT_MAX).collect();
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
                        relationship_kind_suffix(relation.kind, is_en),
                        relation.note
                    ));
                }
            }
            lines.join("\n")
        })
        .collect();
    let header = if is_en {
        "## Entity cards (scene cast — follow canon facts)"
    } else {
        "## 实体卡（本场出场——遵循正典事实）"
    };
    let mut parts = vec![header.to_string()];
    parts.extend(sections);
    Some(parts.join("\n"))
}

/// 读面单源（GET codex 与 TS `mergeCodexView` 同一规则）——文件卡原样在前，名册里
/// 没有文件卡的实体按 [`derive_codex_cards`] 派生卡在后（同 name 派生卡被文件卡
/// 遮蔽）；文件卡缺 `firstChapter`（无键或 null）时自名册 registeredAt 补齐——只补
/// 缺，作者写了的值不覆盖。非对象/无字符串 name 的元素原样透传。磁盘零写入。
///
/// 1826 号前 `get_codex` 只回文件卡：名册派生合并（TS 377 号）在 Rust 腿缺席，
/// 默认引擎上名册确认后实体卡面板恒空。
pub fn merge_codex_view(file_cards: Vec<Value>, roster_markdown: &str) -> Vec<Value> {
    let roster: Vec<CodexRosterEntity> =
        crate::utils::entity_roster::parse_entity_roster(roster_markdown)
            .into_iter()
            .map(|entity| CodexRosterEntity {
                id: entity.id,
                name: entity.name,
                aliases: entity.aliases,
                kind: entity.kind,
                registered_at: entity.registered_at,
            })
            .collect();
    let mut registered: HashMap<&str, i64> = HashMap::with_capacity(roster.len());
    for entity in &roster {
        if entity.registered_at >= 1 {
            registered
                .entry(entity.name.as_str())
                .or_insert(entity.registered_at);
        }
    }
    let derived = derive_codex_cards(&roster);

    let mut known: HashSet<String> = HashSet::with_capacity(file_cards.len());
    let mut out: Vec<Value> = Vec::with_capacity(file_cards.len() + derived.len());
    for mut card in file_cards {
        let name = card.get("name").and_then(Value::as_str).map(str::to_string);
        let Some(name) = name else {
            out.push(card);
            continue;
        };
        let chapter = registered.get(name.as_str()).copied();
        let first_chapter_absent = match card.get("firstChapter") {
            None => true,
            Some(value) => value.is_null(),
        };
        if let (true, Some(chapter)) = (first_chapter_absent, chapter) {
            if let Some(record) = card.as_object_mut() {
                record.insert("firstChapter".to_string(), Value::from(chapter));
            }
        }
        known.insert(name);
        out.push(card);
    }
    for card in derived {
        if !known.contains(&card.name) {
            out.push(serde_json::to_value(&card).expect("EntityCodexCard 序列化不应失败"));
        }
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationshipGraphNode {
    pub name: String,
    /// 实体类别（名册闭集；词表外与名册外节点归 other）。
    pub entity_kind: String,
    /// 登记章（名册 registeredAt；未知缺省——名册外节点恒缺省）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_chapter: Option<i64>,
    /// 是否解析到实体卡（false = 关系指向名册外的名字）。
    pub resolved: bool,
    pub out_degree: usize,
    pub in_degree: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationshipGraphEdge {
    pub from: String,
    pub to: String,
    /// 关系 target 原文（经别名解析时与 to 不同，保留作者写法）。
    pub target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<RelationshipKind>,
    pub note: String,
    /// 对方是否解析到实体卡。
    pub resolved: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationshipGraph {
    /// 生效的登记章过滤（None = 未过滤，序列化为 null）。
    pub chapter: Option<i64>,
    /// 节点按 name 码点序。
    pub nodes: Vec<RelationshipGraphNode>,
    /// 有向边：按 from 码点序，同一主人内保持作者书写顺序（稳定排序）。
    pub edges: Vec<RelationshipGraphEdge>,
    /// 邻接矩阵：matrix[i][j] = 节点 i → 节点 j 的边数。
    pub matrix: Vec<Vec<usize>>,
}

const CODEX_ENTITY_KINDS: [&str; 5] = ["person", "place", "faction", "item", "other"];

/// 实体卡 → 人物关系图谱（TS `buildRelationshipGraph` 1:1 镜像；派生投影，邻接表
/// 与矩阵同出一源——「同一条边在列表与图谱里类型一致」由构造保证）。
///
/// - 节点：通过登记章过滤的实体卡 + 保留下来的边的两端（名册外的对方作为未解析
///   节点，`resolved: false`）；
/// - 边：卡的主人 → 对方；对方先按卡名、再按别名**精确**解析（大小写敏感）；
///   空白 target 的关系条目跳过；
/// - 按登记章过滤：`chapter` 给定（非负）时登记章晚于它的卡连同其关系整体不出现；
///   登记章未知的卡恒在；被指向的对方不受此限。
pub fn build_relationship_graph(
    cards: &[EntityCodexCard],
    chapter: Option<i64>,
) -> RelationshipGraph {
    let chapter = chapter.filter(|value| *value >= 0);
    let parsed: Vec<&EntityCodexCard> = cards.iter().filter(|card| !card.name.is_empty()).collect();

    let mut card_by_name: HashMap<&str, &EntityCodexCard> = HashMap::with_capacity(parsed.len());
    let mut alias_owner: HashMap<&str, &str> = HashMap::new();
    for card in parsed.iter().copied() {
        card_by_name.entry(card.name.as_str()).or_insert(card);
        for alias in &card.aliases {
            if !alias.is_empty() {
                alias_owner
                    .entry(alias.as_str())
                    .or_insert(card.name.as_str());
            }
        }
    }

    let mut node_set: HashSet<&str> = HashSet::new();
    let mut edges: Vec<RelationshipGraphEdge> = Vec::new();
    for card in parsed.iter().copied() {
        if let (Some(chapter), Some(first_chapter)) = (chapter, card.first_chapter) {
            if first_chapter > chapter {
                continue;
            }
        }
        node_set.insert(card.name.as_str());
        for relation in &card.relationships {
            let target = relation.target.trim();
            if target.is_empty() {
                continue;
            }
            let resolved_name = if card_by_name.contains_key(target) {
                Some(target)
            } else {
                alias_owner.get(target).copied()
            };
            node_set.insert(resolved_name.unwrap_or(target));
            edges.push(RelationshipGraphEdge {
                from: card.name.clone(),
                to: resolved_name.unwrap_or(target).to_string(),
                target: relation.target.clone(),
                kind: relation.kind,
                note: relation.note.clone(),
                resolved: resolved_name.is_some(),
            });
        }
    }
    // 稳定排序：同一主人内保持作者书写顺序。
    edges.sort_by(|a, b| a.from.cmp(&b.from));

    let mut names: Vec<&str> = node_set.into_iter().collect();
    names.sort_unstable();
    let index_of: HashMap<&str, usize> = names
        .iter()
        .enumerate()
        .map(|(index, name)| (*name, index))
        .collect();
    let size = names.len();
    let mut out_degree = vec![0usize; size];
    let mut in_degree = vec![0usize; size];
    let mut matrix = vec![vec![0usize; size]; size];
    for edge in &edges {
        let from = index_of[edge.from.as_str()];
        let to = index_of[edge.to.as_str()];
        out_degree[from] += 1;
        in_degree[to] += 1;
        matrix[from][to] += 1;
    }
    let nodes = names
        .into_iter()
        .enumerate()
        .map(|(index, name)| {
            let card = card_by_name.get(name);
            RelationshipGraphNode {
                name: name.to_string(),
                entity_kind: card
                    .map(|card| {
                        if CODEX_ENTITY_KINDS.contains(&card.kind.as_str()) {
                            card.kind.clone()
                        } else {
                            "other".to_string()
                        }
                    })
                    .unwrap_or_else(|| "other".to_string()),
                first_chapter: card
                    .and_then(|card| card.first_chapter)
                    .filter(|chapter| *chapter >= 0),
                resolved: card.is_some(),
                out_degree: out_degree[index],
                in_degree: in_degree[index],
            }
        })
        .collect();
    RelationshipGraph {
        chapter,
        nodes,
        edges,
        matrix,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn relationship_kind_ids_serialize_to_ids_and_round_trip() {
        let ids: Vec<String> = RELATIONSHIP_KIND_IDS
            .into_iter()
            .map(|kind| serde_json::to_value(kind).unwrap())
            .map(|value| value.as_str().unwrap().to_string())
            .collect();
        assert_eq!(
            ids,
            [
                "kin",
                "ally",
                "hostile",
                "romantic",
                "superior",
                "subordinate"
            ]
        );
        for kind in RELATIONSHIP_KIND_IDS {
            let id = relationship_kind_id(kind);
            assert_eq!(normalize_relationship_kind(id), Some(kind));
            assert_eq!(
                serde_json::from_value::<RelationshipKind>(json!(id)).unwrap(),
                kind
            );
        }
    }

    #[test]
    fn normalize_relationship_kind_is_exact_and_tolerant() {
        assert_eq!(
            normalize_relationship_kind(" Kin "),
            Some(RelationshipKind::Kin)
        );
        assert_eq!(
            normalize_relationship_kind("HOSTILE"),
            Some(RelationshipKind::Hostile)
        );
        assert_eq!(normalize_relationship_kind("enemy"), None);
        assert_eq!(normalize_relationship_kind("敌对"), None);
        assert_eq!(normalize_relationship_kind(""), None);
    }

    /// 1826 号缺陷的回归锚：一条关系缺 note / 带闭集外 kind / 缺 target，只影响
    /// 那一条（补空串 / 摘键 / 跳过），整张卡与其余关系照常读入。
    ///
    /// 纯空白 target **保留**：读面只认 target 的字符串类型（TS `isRelationshipLike`
    /// 同口径，坏行留给编辑器可见可改）；空白对方只在图谱层跳过。
    #[test]
    fn relationship_read_is_lenient_per_entry_not_per_card() {
        let card: EntityCodexCard = serde_json::from_value(json!({
            "name": "林动",
            "relationships": [
                { "target": "应默存", "note": "授业恩师", "kind": "superior" },
                { "target": "林琅天", "kind": "enemy" },
                { "target": "林小龙" },
                { "target": "   " },
                { "note": "没有对方" },
                "不是对象",
                { "target": 42, "note": "target 非字符串" },
                { "target": "绫清竹", "note": 7, "kind": "ROMANTIC" }
            ]
        }))
        .expect("整卡必须读入");
        assert_eq!(
            card.relationships,
            [
                CodexRelationship {
                    target: "应默存".to_string(),
                    note: "授业恩师".to_string(),
                    kind: Some(RelationshipKind::Superior),
                },
                CodexRelationship {
                    target: "林琅天".to_string(),
                    note: String::new(),
                    kind: None,
                },
                CodexRelationship {
                    target: "林小龙".to_string(),
                    note: String::new(),
                    kind: None,
                },
                CodexRelationship {
                    target: "   ".to_string(),
                    note: String::new(),
                    kind: None,
                },
                CodexRelationship {
                    target: "绫清竹".to_string(),
                    note: String::new(),
                    kind: Some(RelationshipKind::Romantic),
                },
            ]
        );
    }

    #[test]
    fn relationships_non_array_reads_empty_and_bad_kind_types_read_none() {
        let card: EntityCodexCard =
            serde_json::from_value(json!({ "name": "林动", "relationships": "坏形态" }))
                .expect("非数组关系列表不得拒收整卡");
        assert!(card.relationships.is_empty());
        for bad in [
            json!(null),
            json!(3),
            json!({ "id": "kin" }),
            json!(["kin"]),
        ] {
            let relation: CodexRelationship = serde_json::from_value(json!({
                "target": "林琅天", "note": "夺妻之恨", "kind": bad
            }))
            .expect("kind 非字符串不得拒收关系");
            assert_eq!(relation.kind, None);
            assert_eq!(
                serde_json::to_value(&relation).unwrap(),
                json!({ "target": "林琅天", "note": "夺妻之恨" }),
                "未标注立场时键不出现在序列化面"
            );
        }
    }

    #[test]
    fn first_chapter_reads_leniently() {
        for (raw, expected) in [
            (json!(3), Some(3)),
            (json!(2.0), Some(2)),
            (json!(0), Some(0)),
            (json!(null), None),
            (json!(-1), None),
            (json!(2.5), None),
            (json!("3"), None),
        ] {
            let card: EntityCodexCard = serde_json::from_value(json!({
                "name": "林动", "firstChapter": raw
            }))
            .expect("firstChapter 非法不得拒收整卡");
            assert_eq!(card.first_chapter, expected, "firstChapter={raw}");
        }
        let card: EntityCodexCard = serde_json::from_value(json!({ "name": "林动" })).unwrap();
        assert_eq!(card.first_chapter, None);
    }

    /// 全字段宽容读的回归锚：手改 JSON 里各字段类型不符时，坏字段归缺省、整卡保留
    /// （修前任一处类型错都让整卡掉出 composer 注入面，TS 腿却照常读入）。
    #[test]
    fn card_read_is_lenient_per_field_not_per_card() {
        let card: EntityCodexCard = serde_json::from_value(json!({
            "name": "林动",
            "aliases": "武祖",
            "kind": 7,
            "summary": ["不是字符串"],
            "facts": "一段话",
            "relationships": [{ "target": "青阳镇" }]
        }))
        .expect("字段类型错不得拒收整卡");
        assert_eq!(card.aliases, Vec::<String>::new());
        assert_eq!(card.kind, "other");
        assert_eq!(card.summary, "");
        assert_eq!(card.facts, Vec::<String>::new());
        assert_eq!(card.relationships.len(), 1);

        let card: EntityCodexCard = serde_json::from_value(json!({
            "name": "林动",
            "aliases": ["武祖", 3, "林家小子"],
            "facts": [1, "佩祖符", null]
        }))
        .unwrap();
        assert_eq!(card.aliases, ["武祖", "林家小子"]);
        assert_eq!(card.facts, ["佩祖符"]);

        // 缺 kind 的缺省值与 TS 一致归 other（此前 serde default 给的是空串）。
        let card: EntityCodexCard = serde_json::from_value(json!({ "name": "林动" })).unwrap();
        assert_eq!(card.kind, "other");
    }

    /// 卡名是唯一的卡级边界（1826 号 golden 差分钓出）：空串名卡在 TS 腿被
    /// `normalizeCodexCards` 跳过，Rust 腿此前因 `name: String` 照常读入注入面。
    /// 纯空白名保留（TS 只看长度）。
    #[test]
    fn nameless_cards_are_rejected_at_the_card_boundary() {
        for raw in [
            json!({ "name": "", "facts": ["无名卡的事实"] }),
            json!({ "facts": ["缺 name"] }),
            json!({ "name": 7 }),
            json!({ "name": null }),
        ] {
            assert!(
                serde_json::from_value::<EntityCodexCard>(raw.clone()).is_err(),
                "无名卡须整卡拒收：{raw}"
            );
        }
        let blank: EntityCodexCard = serde_json::from_value(json!({ "name": "   " })).unwrap();
        assert_eq!(blank.name, "   ");

        // composer 的读法：无名卡掉出、有名卡照常进注入面。
        let cards = [
            json!({ "name": "", "facts": ["无名卡"] }),
            json!({ "facts": ["没有 name 键"] }),
            json!({ "name": "林动", "facts": ["佩祖符"] }),
        ];
        let loaded: Vec<EntityCodexCard> = cards
            .iter()
            .filter_map(|card| serde_json::from_value(card.clone()).ok())
            .collect();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].name, "林动");
    }

    #[test]
    fn relationship_kind_suffix_matches_render_form() {
        assert_eq!(relationship_kind_suffix(None, false), "");
        assert_eq!(relationship_kind_suffix(None, true), "");
        assert_eq!(
            relationship_kind_suffix(Some(RelationshipKind::Hostile), false),
            "（敌对）"
        );
        assert_eq!(
            relationship_kind_suffix(Some(RelationshipKind::Hostile), true),
            " (Hostile)"
        );
    }

    /// composer 的读法（`load_codex_entries`）：逐卡 `from_value(..).ok()`——修前一张
    /// 缺 note 的卡在这里整张消失；修后照常进入注入面。
    #[test]
    fn composer_style_card_load_keeps_card_with_noteless_relation() {
        let cards: Vec<Value> = serde_json::from_str::<Value>(
            r#"{"cards":[{"name":"林动","facts":["佩祖符"],"relationships":[{"target":"青阳镇"}]}]}"#,
        )
        .unwrap()["cards"]
        .as_array()
        .unwrap()
        .clone();
        let loaded: Vec<EntityCodexCard> = cards
            .iter()
            .filter_map(|card| serde_json::from_value(card.clone()).ok())
            .collect();
        assert_eq!(loaded.len(), 1, "缺 note 的关系不得让整卡掉出注入面");
        assert_eq!(loaded[0].facts, ["佩祖符"]);
        assert_eq!(loaded[0].relationships[0].target, "青阳镇");
        assert_eq!(loaded[0].relationships[0].note, "");
    }
}
