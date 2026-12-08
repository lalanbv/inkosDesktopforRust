//! R117（1816 号）：助手页面上下文闭集契约与系统提示抬头纯函数（0GC 栈上表示）。
//!
//! 与 TS `packages/core/src/utils/page-context.ts` 逐值同构，共享 golden
//! `packages/core/src/__tests__/golden/page-context-vectors.json` 与 R68
//! `schema-parity`（`pageContext`/`pageAnchor`/`pageProgressSummary`）双守卫锁定。
//!
//! 0GC 设计要点：
//! - 全部结构（[`PageContext`] / [`PageAnchor`] / [`PageProgressSummary`] / [`CompletedFacets`]）
//!   均为 `Copy` 栈值，无 `String`/`Vec` 堆分配；`completedFacets` 用 1 字节位图去重与定序；
//! - [`write_page_context_header`] 直接写入调用方 `String` 缓冲区（`system_prompt` 可变尾部），
//!   格式化热路径零中间分配；
//! - [`normalize_page_context`] 走引用解析（零克隆）；[`normalize_page_context_json`] 走自定义
//!   流式 `serde::de::Visitor`，零 `serde_json::Value` 物化，完整请求解析 0 allocs。

use std::borrow::Cow;
use std::fmt::{self, Write as _};

use serde::de::{self, Deserializer, MapAccess, SeqAccess, Visitor};
use serde::ser::SerializeSeq;
use serde::{Deserialize, Serialize, Serializer};
use serde_json::Value;
#[cfg(feature = "export-bindings")]
use ts_rs::TS;

pub const MAX_PAGE_CHAPTER_NUMBER: u32 = 100_000;
pub const MAX_PAGE_ANCHOR_LINE: u32 = 1_000_000;
pub const MAX_PAGE_PROGRESS_FACETS_INPUT: usize = 32;

/// Studio 页面闭集标识（28 值，与 TS `HashRoute["page"]` 双向全等）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[cfg_attr(feature = "schema-export", derive(schemars::JsonSchema))]
#[serde(rename_all = "kebab-case")]
pub enum StudioPageId {
    Dashboard,
    Chat,
    Book,
    BookSettings,
    BookTimeline,
    Genres,
    BookCreate,
    Work,
    WorkChat,
    Services,
    Onboarding,
    ProjectSettings,
    ServiceDetail,
    Chapter,
    Analytics,
    Truth,
    Daemon,
    Logs,
    Style,
    Translation,
    Import,
    Radar,
    Doctor,
    Play,
    Film,
    Flow,
    FilmAuthor,
    FilmStudio,
}

impl StudioPageId {
    pub const ALL: [StudioPageId; 28] = [
        Self::Dashboard,
        Self::Chat,
        Self::Book,
        Self::BookSettings,
        Self::BookTimeline,
        Self::Genres,
        Self::BookCreate,
        Self::Work,
        Self::WorkChat,
        Self::Services,
        Self::Onboarding,
        Self::ProjectSettings,
        Self::ServiceDetail,
        Self::Chapter,
        Self::Analytics,
        Self::Truth,
        Self::Daemon,
        Self::Logs,
        Self::Style,
        Self::Translation,
        Self::Import,
        Self::Radar,
        Self::Doctor,
        Self::Play,
        Self::Film,
        Self::Flow,
        Self::FilmAuthor,
        Self::FilmStudio,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Dashboard => "dashboard",
            Self::Chat => "chat",
            Self::Book => "book",
            Self::BookSettings => "book-settings",
            Self::BookTimeline => "book-timeline",
            Self::Genres => "genres",
            Self::BookCreate => "book-create",
            Self::Work => "work",
            Self::WorkChat => "work-chat",
            Self::Services => "services",
            Self::Onboarding => "onboarding",
            Self::ProjectSettings => "project-settings",
            Self::ServiceDetail => "service-detail",
            Self::Chapter => "chapter",
            Self::Analytics => "analytics",
            Self::Truth => "truth",
            Self::Daemon => "daemon",
            Self::Logs => "logs",
            Self::Style => "style",
            Self::Translation => "translation",
            Self::Import => "import",
            Self::Radar => "radar",
            Self::Doctor => "doctor",
            Self::Play => "play",
            Self::Film => "film",
            Self::Flow => "flow",
            Self::FilmAuthor => "film-author",
            Self::FilmStudio => "film-studio",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "dashboard" => Some(Self::Dashboard),
            "chat" => Some(Self::Chat),
            "book" => Some(Self::Book),
            "book-settings" => Some(Self::BookSettings),
            "book-timeline" => Some(Self::BookTimeline),
            "genres" => Some(Self::Genres),
            "book-create" => Some(Self::BookCreate),
            "work" => Some(Self::Work),
            "work-chat" => Some(Self::WorkChat),
            "services" => Some(Self::Services),
            "onboarding" => Some(Self::Onboarding),
            "project-settings" => Some(Self::ProjectSettings),
            "service-detail" => Some(Self::ServiceDetail),
            "chapter" => Some(Self::Chapter),
            "analytics" => Some(Self::Analytics),
            "truth" => Some(Self::Truth),
            "daemon" => Some(Self::Daemon),
            "logs" => Some(Self::Logs),
            "style" => Some(Self::Style),
            "translation" => Some(Self::Translation),
            "import" => Some(Self::Import),
            "radar" => Some(Self::Radar),
            "doctor" => Some(Self::Doctor),
            "play" => Some(Self::Play),
            "film" => Some(Self::Film),
            "flow" => Some(Self::Flow),
            "film-author" => Some(Self::FilmAuthor),
            "film-studio" => Some(Self::FilmStudio),
            _ => None,
        }
    }

    pub const fn label(self, is_zh: bool) -> &'static str {
        match (self, is_zh) {
            (Self::Dashboard, true) => "工作台",
            (Self::Dashboard, false) => "Dashboard",
            (Self::Chat, true) => "自由对话",
            (Self::Chat, false) => "General Chat",
            (Self::Book, true) => "书籍工作区",
            (Self::Book, false) => "Book Workspace",
            (Self::BookSettings, true) => "书籍设置",
            (Self::BookSettings, false) => "Book Settings",
            (Self::BookTimeline, true) => "故事时间线",
            (Self::BookTimeline, false) => "Book Timeline",
            (Self::Genres, true) => "题材管理",
            (Self::Genres, false) => "Genre Manager",
            (Self::BookCreate, true) => "新建书籍",
            (Self::BookCreate, false) => "Create Book",
            (Self::Work, true) => "作品总览",
            (Self::Work, false) => "Work Inspector",
            (Self::WorkChat, true) => "作品对话",
            (Self::WorkChat, false) => "Work Chat",
            (Self::Services, true) => "模型服务",
            (Self::Services, false) => "Model Services",
            (Self::Onboarding, true) => "新手向导",
            (Self::Onboarding, false) => "Onboarding Wizard",
            (Self::ProjectSettings, true) => "项目设置",
            (Self::ProjectSettings, false) => "Project Settings",
            (Self::ServiceDetail, true) => "服务详情",
            (Self::ServiceDetail, false) => "Service Detail",
            (Self::Chapter, true) => "章节阅读与编辑",
            (Self::Chapter, false) => "Chapter Editor",
            (Self::Analytics, true) => "数据分析",
            (Self::Analytics, false) => "Analytics",
            (Self::Truth, true) => "设定与真相文件",
            (Self::Truth, false) => "Truth Files",
            (Self::Daemon, true) => "守护进程",
            (Self::Daemon, false) => "Daemon Control",
            (Self::Logs, true) => "运行日志",
            (Self::Logs, false) => "Log Viewer",
            (Self::Style, true) => "文风管理",
            (Self::Style, false) => "Style Manager",
            (Self::Translation, true) => "翻译管理",
            (Self::Translation, false) => "Translation Manager",
            (Self::Import, true) => "导入中心",
            (Self::Import, false) => "Import Manager",
            (Self::Radar, true) => "热点雷达",
            (Self::Radar, false) => "Market Radar",
            (Self::Doctor, true) => "环境诊断",
            (Self::Doctor, false) => "Environment Doctor",
            (Self::Play, true) => "互动世界游玩",
            (Self::Play, false) => "Interactive World",
            (Self::Film, true) => "互动影游树",
            (Self::Film, false) => "Interactive Film Graph",
            (Self::Flow, true) => "流程视图",
            (Self::Flow, false) => "Flow View",
            (Self::FilmAuthor, true) => "互动影游创作",
            (Self::FilmAuthor, false) => "Interactive Film Authoring",
            (Self::FilmStudio, true) => "影游制作工坊",
            (Self::FilmStudio, false) => "Interactive Film Studio",
        }
    }
}

/// 进度摘要中的已完成面闭集（7 项）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[cfg_attr(feature = "schema-export", derive(schemars::JsonSchema))]
#[serde(rename_all = "kebab-case")]
pub enum PageProgressFacet {
    Bible,
    Outline,
    Characters,
    Chapters,
    Audit,
    Truth,
    Cover,
}

impl PageProgressFacet {
    pub const ALL: [PageProgressFacet; 7] = [
        Self::Bible,
        Self::Outline,
        Self::Characters,
        Self::Chapters,
        Self::Audit,
        Self::Truth,
        Self::Cover,
    ];

    pub const fn bit(self) -> u8 {
        match self {
            Self::Bible => 1 << 0,
            Self::Outline => 1 << 1,
            Self::Characters => 1 << 2,
            Self::Chapters => 1 << 3,
            Self::Audit => 1 << 4,
            Self::Truth => 1 << 5,
            Self::Cover => 1 << 6,
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "bible" => Some(Self::Bible),
            "outline" => Some(Self::Outline),
            "characters" => Some(Self::Characters),
            "chapters" => Some(Self::Chapters),
            "audit" => Some(Self::Audit),
            "truth" => Some(Self::Truth),
            "cover" => Some(Self::Cover),
            _ => None,
        }
    }

    pub const fn label(self, is_zh: bool) -> &'static str {
        match (self, is_zh) {
            (Self::Bible, true) => "世界观设定",
            (Self::Bible, false) => "world bible",
            (Self::Outline, true) => "大纲",
            (Self::Outline, false) => "outline",
            (Self::Characters, true) => "角色卡",
            (Self::Characters, false) => "characters",
            (Self::Chapters, true) => "正文",
            (Self::Chapters, false) => "chapters",
            (Self::Audit, true) => "审稿",
            (Self::Audit, false) => "audit",
            (Self::Truth, true) => "真相文件",
            (Self::Truth, false) => "truth files",
            (Self::Cover, true) => "封面",
            (Self::Cover, false) => "cover",
        }
    }
}

/// 0GC 位图集合：用 1 字节存 7 个进度面，自动去重且按 `PageProgressFacet::ALL` 规范序输出。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct CompletedFacets(u8);

impl CompletedFacets {
    pub const EMPTY: Self = Self(0);

    pub const fn from_slice(facets: &[PageProgressFacet]) -> Self {
        let mut mask = 0u8;
        let mut idx = 0;
        while idx < facets.len() {
            mask |= facets[idx].bit();
            idx += 1;
        }
        Self(mask)
    }

    pub const fn is_empty(self) -> bool {
        self.0 == 0
    }

    pub const fn len(self) -> usize {
        self.0.count_ones() as usize
    }

    pub const fn contains(self, facet: PageProgressFacet) -> bool {
        (self.0 & facet.bit()) != 0
    }

    pub fn insert(&mut self, facet: PageProgressFacet) {
        self.0 |= facet.bit();
    }
}

impl Serialize for CompletedFacets {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut seq = serializer.serialize_seq(Some(self.len()))?;
        for facet in PageProgressFacet::ALL {
            if self.contains(facet) {
                seq.serialize_element(&facet)?;
            }
        }
        seq.end()
    }
}

impl<'de> Deserialize<'de> for CompletedFacets {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct FacetsVisitor;
        impl<'de> Visitor<'de> for FacetsVisitor {
            type Value = CompletedFacets;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("an array of progress facet identifiers")
            }

            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut set = CompletedFacets::EMPTY;
                let mut count = 0usize;
                while let Some(item) = seq.next_element::<PageProgressFacet>()? {
                    count += 1;
                    if count > MAX_PAGE_PROGRESS_FACETS_INPUT {
                        return Err(de::Error::custom(
                            "completedFacets exceeds maximum input length",
                        ));
                    }
                    set.insert(item);
                }
                Ok(set)
            }
        }
        deserializer.deserialize_seq(FacetsVisitor)
    }
}

/// 正文行范围锚点（1-based，闭区间 `from_line <= to_line`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[cfg_attr(feature = "schema-export", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageAnchor {
    pub from_line: u32,
    pub to_line: u32,
}

/// 可选进度摘要（v19 §4 增补：总章数 + 已完成面闭集）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[cfg_attr(feature = "schema-export", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageProgressSummary {
    pub total_chapters: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(
        feature = "schema-export",
        schemars(with = "Option<Vec<PageProgressFacet>>")
    )]
    #[cfg_attr(feature = "export-bindings", ts(as = "Option<Vec<PageProgressFacet>>"))]
    pub completed_facets: Option<CompletedFacets>,
}

/// 助手页面上下文闭集请求体（零自由文本）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "export-bindings", derive(TS))]
#[cfg_attr(feature = "export-bindings", ts(export))]
#[cfg_attr(feature = "schema-export", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageContext {
    pub page_id: StudioPageId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chapter_number: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor: Option<PageAnchor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<PageProgressSummary>,
}

fn parse_safe_bounded_u32(value: &Value, field: &str, min: u32, max: u32) -> Result<u32, String> {
    let parsed = if let Some(u) = value.as_u64() {
        Some(u)
    } else if let Some(i) = value.as_i64() {
        (i >= 0).then_some(i as u64)
    } else if let Some(f) = value.as_f64() {
        // 与 TS `Number.isSafeInteger` 逐边界对齐：允许 `3.0`，拒收小数、NaN/Inf、> 2^53-1。
        const MAX_SAFE_INT: f64 = 9_007_199_254_740_991.0;
        if f.is_finite() && (0.0..=MAX_SAFE_INT).contains(&f) && f.fract() == 0.0 {
            Some(f as u64)
        } else {
            None
        }
    } else {
        None
    };

    match parsed {
        Some(n) if (u64::from(min)..=u64::from(max)).contains(&n) => Ok(n as u32),
        _ => Err(format!(
            "{field} must be an integer between {min} and {max}"
        )),
    }
}

/// 从 JSON `Option<&Value>` 校验并归一化 [`PageContext`]（栈上 `Copy`，成功路径 0 allocs）。
pub fn normalize_page_context(value: Option<&Value>) -> Result<Option<PageContext>, String> {
    let Some(raw) = value else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    let Some(obj) = raw.as_object() else {
        return Err("pageContext must be an object".to_string());
    };

    for key in obj.keys() {
        if !matches!(
            key.as_str(),
            "pageId" | "chapterNumber" | "anchor" | "progress"
        ) {
            return Err(format!("Unknown pageContext field: {key}"));
        }
    }

    let page_id = match obj.get("pageId").and_then(Value::as_str) {
        Some(raw_id) => StudioPageId::parse(raw_id)
            .ok_or_else(|| format!("Invalid pageContext.pageId: {raw_id}"))?,
        None => {
            let shown = obj
                .get("pageId")
                .map(ToString::to_string)
                .unwrap_or_else(|| "undefined".to_string());
            return Err(format!("Invalid pageContext.pageId: {shown}"));
        }
    };

    let chapter_number = match obj.get("chapterNumber") {
        None | Some(Value::Null) => None,
        Some(v) => Some(parse_safe_bounded_u32(
            v,
            "pageContext.chapterNumber",
            1,
            MAX_PAGE_CHAPTER_NUMBER,
        )?),
    };

    let anchor = match obj.get("anchor") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let Some(anchor_obj) = v.as_object() else {
                return Err("pageContext.anchor must be an object".to_string());
            };
            for key in anchor_obj.keys() {
                if !matches!(key.as_str(), "fromLine" | "toLine") {
                    return Err(format!("Unknown pageContext.anchor field: {key}"));
                }
            }
            let from_line = match anchor_obj.get("fromLine") {
                Some(fv) => parse_safe_bounded_u32(
                    fv,
                    "pageContext.anchor.fromLine",
                    1,
                    MAX_PAGE_ANCHOR_LINE,
                )?,
                None => {
                    return Err(format!(
                        "pageContext.anchor.fromLine must be an integer between 1 and {MAX_PAGE_ANCHOR_LINE}"
                    ))
                }
            };
            let to_line = match anchor_obj.get("toLine") {
                Some(tv) => parse_safe_bounded_u32(
                    tv,
                    "pageContext.anchor.toLine",
                    1,
                    MAX_PAGE_ANCHOR_LINE,
                )?,
                None => {
                    return Err(format!(
                        "pageContext.anchor.toLine must be an integer between 1 and {MAX_PAGE_ANCHOR_LINE}"
                    ))
                }
            };
            if from_line > to_line {
                return Err("pageContext.anchor.fromLine must be <= toLine".to_string());
            }
            Some(PageAnchor { from_line, to_line })
        }
    };

    let progress = match obj.get("progress") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let Some(prog_obj) = v.as_object() else {
                return Err("pageContext.progress must be an object".to_string());
            };
            for key in prog_obj.keys() {
                if !matches!(key.as_str(), "totalChapters" | "completedFacets") {
                    return Err(format!("Unknown pageContext.progress field: {key}"));
                }
            }
            let total_chapters = match prog_obj.get("totalChapters") {
                Some(tv) => parse_safe_bounded_u32(
                    tv,
                    "pageContext.progress.totalChapters",
                    0,
                    MAX_PAGE_CHAPTER_NUMBER,
                )?,
                None => {
                    return Err(format!(
                        "pageContext.progress.totalChapters must be an integer between 0 and {MAX_PAGE_CHAPTER_NUMBER}"
                    ))
                }
            };
            let completed_facets = match prog_obj.get("completedFacets") {
                None | Some(Value::Null) => None,
                Some(fv) => {
                    let Some(arr) = fv.as_array() else {
                        return Err(
                            "pageContext.progress.completedFacets must be an array".to_string()
                        );
                    };
                    if arr.len() > MAX_PAGE_PROGRESS_FACETS_INPUT {
                        return Err(format!(
                            "pageContext.progress.completedFacets exceeds maximum length {MAX_PAGE_PROGRESS_FACETS_INPUT}"
                        ));
                    }
                    let mut set = CompletedFacets::EMPTY;
                    for item in arr {
                        let Some(raw_facet) = item.as_str() else {
                            return Err(format!(
                                "Invalid pageContext.progress.completedFacets item: {item}"
                            ));
                        };
                        let facet = PageProgressFacet::parse(raw_facet).ok_or_else(|| {
                            format!(
                                "Invalid pageContext.progress.completedFacets item: {raw_facet}"
                            )
                        })?;
                        set.insert(facet);
                    }
                    (!set.is_empty()).then_some(set)
                }
            };
            Some(PageProgressSummary {
                total_chapters,
                completed_facets,
            })
        }
    };

    Ok(Some(PageContext {
        page_id,
        chapter_number,
        anchor,
        progress,
    }))
}

/// 零 `serde_json::Value` 物化流式反序列化器：直接从 JSON 文本流校验并产出 [`Option<PageContext>`]（成功路径 0 allocs）。
pub fn normalize_page_context_json(raw: &str) -> Result<Option<PageContext>, String> {
    // 标准 `serde` 对 `Cow<'de, str>` 的 `Deserialize` 实现会默认走 `deserialize_string` 强制分配；
    // 自定义 `BorrowedKey` 在无转义键上走 `visit_borrowed_str` 零分配借用，仅在 `\uXXXX` 转义键上分配。
    struct BorrowedKey<'de>(Cow<'de, str>);
    impl<'de> Deserialize<'de> for BorrowedKey<'de> {
        fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            struct KeyVisitor;
            impl<'de> Visitor<'de> for KeyVisitor {
                type Value = BorrowedKey<'de>;

                fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                    f.write_str("a JSON object key")
                }

                fn visit_borrowed_str<E: de::Error>(self, v: &'de str) -> Result<Self::Value, E> {
                    Ok(BorrowedKey(Cow::Borrowed(v)))
                }

                fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                    Ok(BorrowedKey(Cow::Owned(v.to_owned())))
                }

                fn visit_string<E: de::Error>(self, v: String) -> Result<Self::Value, E> {
                    Ok(BorrowedKey(Cow::Owned(v)))
                }
            }
            deserializer.deserialize_str(KeyVisitor)
        }
    }

    struct StrictU32<const MIN: u32, const MAX: u32>(u32);
    impl<'de, const MIN: u32, const MAX: u32> Deserialize<'de> for StrictU32<MIN, MAX> {
        fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            struct NumVisitor<const MIN: u32, const MAX: u32>;
            impl<const MIN: u32, const MAX: u32> Visitor<'_> for NumVisitor<MIN, MAX> {
                type Value = StrictU32<MIN, MAX>;

                fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                    write!(f, "an integer between {MIN} and {MAX}")
                }

                fn visit_u64<E: de::Error>(self, v: u64) -> Result<Self::Value, E> {
                    if (u64::from(MIN)..=u64::from(MAX)).contains(&v) {
                        Ok(StrictU32(v as u32))
                    } else {
                        Err(E::custom("integer out of bounds"))
                    }
                }

                fn visit_i64<E: de::Error>(self, v: i64) -> Result<Self::Value, E> {
                    if (i64::from(MIN)..=i64::from(MAX)).contains(&v) {
                        Ok(StrictU32(v as u32))
                    } else {
                        Err(E::custom("integer out of bounds"))
                    }
                }

                fn visit_f64<E: de::Error>(self, v: f64) -> Result<Self::Value, E> {
                    const MAX_SAFE_INT: f64 = 9_007_199_254_740_991.0;
                    if v.is_finite()
                        && (0.0..=MAX_SAFE_INT).contains(&v)
                        && v.fract() == 0.0
                        && (f64::from(MIN)..=f64::from(MAX)).contains(&v)
                    {
                        Ok(StrictU32(v as u32))
                    } else {
                        Err(E::custom("integer out of bounds"))
                    }
                }
            }
            deserializer.deserialize_any(NumVisitor)
        }
    }

    struct RawAnchor(PageAnchor);
    impl<'de> Deserialize<'de> for RawAnchor {
        fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            struct AnchorVisitor;
            impl<'de> Visitor<'de> for AnchorVisitor {
                type Value = RawAnchor;

                fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                    f.write_str("pageContext.anchor object")
                }

                fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                    let mut from_line: Option<u32> = None;
                    let mut to_line: Option<u32> = None;
                    while let Some(key) = map.next_key::<BorrowedKey<'de>>()? {
                        match key.0.as_ref() {
                            "fromLine" => {
                                from_line =
                                    Some(map.next_value::<StrictU32<1, MAX_PAGE_ANCHOR_LINE>>()?.0);
                            }
                            "toLine" => {
                                to_line =
                                    Some(map.next_value::<StrictU32<1, MAX_PAGE_ANCHOR_LINE>>()?.0);
                            }
                            _ => return Err(de::Error::custom("unknown anchor field")),
                        }
                    }
                    let from_line =
                        from_line.ok_or_else(|| de::Error::missing_field("fromLine"))?;
                    let to_line = to_line.ok_or_else(|| de::Error::missing_field("toLine"))?;
                    if from_line > to_line {
                        return Err(de::Error::custom("fromLine must be <= toLine"));
                    }
                    Ok(RawAnchor(PageAnchor { from_line, to_line }))
                }
            }
            deserializer.deserialize_map(AnchorVisitor)
        }
    }

    struct RawProgress(PageProgressSummary);
    impl<'de> Deserialize<'de> for RawProgress {
        fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            struct ProgressVisitor;
            impl<'de> Visitor<'de> for ProgressVisitor {
                type Value = RawProgress;

                fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                    f.write_str("pageContext.progress object")
                }

                fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                    let mut total_chapters: Option<u32> = None;
                    let mut completed_facets: Option<CompletedFacets> = None;
                    while let Some(key) = map.next_key::<BorrowedKey<'de>>()? {
                        match key.0.as_ref() {
                            "totalChapters" => {
                                total_chapters = Some(
                                    map.next_value::<StrictU32<0, MAX_PAGE_CHAPTER_NUMBER>>()?.0,
                                );
                            }
                            "completedFacets" => {
                                let raw: Option<CompletedFacets> = map.next_value()?;
                                completed_facets = raw.filter(|f| !f.is_empty());
                            }
                            _ => return Err(de::Error::custom("unknown progress field")),
                        }
                    }
                    let total_chapters =
                        total_chapters.ok_or_else(|| de::Error::missing_field("totalChapters"))?;
                    Ok(RawProgress(PageProgressSummary {
                        total_chapters,
                        completed_facets,
                    }))
                }
            }
            deserializer.deserialize_map(ProgressVisitor)
        }
    }

    struct RawPageContext(PageContext);
    impl<'de> Deserialize<'de> for RawPageContext {
        fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            struct RootVisitor;
            impl<'de> Visitor<'de> for RootVisitor {
                type Value = RawPageContext;

                fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                    f.write_str("pageContext object")
                }

                fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                    let mut page_id: Option<StudioPageId> = None;
                    let mut chapter_number: Option<u32> = None;
                    let mut anchor: Option<PageAnchor> = None;
                    let mut progress: Option<PageProgressSummary> = None;
                    while let Some(key) = map.next_key::<BorrowedKey<'de>>()? {
                        match key.0.as_ref() {
                            "pageId" => {
                                page_id = Some(map.next_value::<StudioPageId>()?);
                            }
                            "chapterNumber" => {
                                chapter_number = map
                                    .next_value::<Option<StrictU32<1, MAX_PAGE_CHAPTER_NUMBER>>>()?
                                    .map(|v| v.0);
                            }
                            "anchor" => {
                                anchor = map.next_value::<Option<RawAnchor>>()?.map(|a| a.0);
                            }
                            "progress" => {
                                progress = map.next_value::<Option<RawProgress>>()?.map(|p| p.0);
                            }
                            _ => return Err(de::Error::custom("unknown pageContext field")),
                        }
                    }
                    let page_id = page_id.ok_or_else(|| de::Error::missing_field("pageId"))?;
                    Ok(RawPageContext(PageContext {
                        page_id,
                        chapter_number,
                        anchor,
                        progress,
                    }))
                }
            }
            deserializer.deserialize_map(RootVisitor)
        }
    }

    serde_json::from_str::<Option<RawPageContext>>(raw)
        .map(|opt| opt.map(|v| v.0))
        .map_err(|err| err.to_string())
}

/// 0GC 直写单行系统提示抬头到目标缓冲区（与 TS `formatPageContextHeader` 逐字同构）。
pub fn write_page_context_header(out: &mut String, context: &PageContext, is_zh: bool) {
    let label = context.page_id.label(is_zh);
    let page_id = context.page_id.as_str();
    if is_zh {
        out.push_str("[页面上下文] 当前页面：");
        out.push_str(label);
        out.push_str("（pageId=");
        out.push_str(page_id);
        out.push('）');
    } else {
        out.push_str("[Page Context] Current page: ");
        out.push_str(label);
        out.push_str(" (pageId=");
        out.push_str(page_id);
        out.push(')');
    }

    if let Some(ch) = context.chapter_number {
        if is_zh {
            let _ = write!(out, "｜当前章节：第 {ch} 章");
        } else {
            let _ = write!(out, " | Chapter: #{ch}");
        }
    }

    if let Some(anchor) = context.anchor {
        if anchor.from_line == anchor.to_line {
            if is_zh {
                let _ = write!(out, "｜焦点行：第 {} 行", anchor.from_line);
            } else {
                let _ = write!(out, " | Focus lines: L{}", anchor.from_line);
            }
        } else if is_zh {
            let _ = write!(
                out,
                "｜焦点行：第 {}–{} 行",
                anchor.from_line, anchor.to_line
            );
        } else {
            let _ = write!(
                out,
                " | Focus lines: L{}-L{}",
                anchor.from_line, anchor.to_line
            );
        }
    }

    if let Some(progress) = context.progress {
        if let Some(facets) = progress.completed_facets.filter(|f| !f.is_empty()) {
            if is_zh {
                let _ = write!(out, "｜当前进度：{} 章（已完成：", progress.total_chapters);
            } else {
                let _ = write!(
                    out,
                    " | Progress: {} chapters (completed: ",
                    progress.total_chapters
                );
            }
            let sep = if is_zh { "、" } else { ", " };
            let mut first = true;
            for facet in PageProgressFacet::ALL {
                if facets.contains(facet) {
                    if !first {
                        out.push_str(sep);
                    }
                    first = false;
                    out.push_str(facet.label(is_zh));
                }
            }
            out.push(if is_zh { '）' } else { ')' });
        } else if is_zh {
            let _ = write!(out, "｜当前进度：{} 章", progress.total_chapters);
        } else {
            let _ = write!(out, " | Progress: {} chapters", progress.total_chapters);
        }
    }
}

/// 便捷分配版：预估容量一次分配产出抬头行（完整 UTF-8 中文抬头 ≤ 256B，零扩容）。
pub fn format_page_context_header(context: &PageContext, is_zh: bool) -> String {
    let mut out = String::with_capacity(256);
    write_page_context_header(&mut out, context, is_zh);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn shared_golden_vectors_match_exactly() {
        let raw = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../packages/core/src/__tests__/golden/page-context-vectors.json"
        ));
        let golden: Value = serde_json::from_str(raw).expect("valid golden json");

        // 1. 28 页面闭集全等
        let golden_pages: Vec<&str> = golden["pageIds"]
            .as_array()
            .expect("pageIds array")
            .iter()
            .map(|v| v.as_str().expect("string pageId"))
            .collect();
        let rust_pages: Vec<&str> = StudioPageId::ALL.iter().map(|p| p.as_str()).collect();
        assert_eq!(rust_pages, golden_pages, "StudioPageId 闭集与 golden 漂移");

        // 2. 7 进度面闭集全等
        let golden_facets: Vec<&str> = golden["progressFacets"]
            .as_array()
            .expect("progressFacets array")
            .iter()
            .map(|v| v.as_str().expect("string facet"))
            .collect();
        let rust_facets: Vec<&str> = PageProgressFacet::ALL
            .iter()
            .map(|f| match f {
                PageProgressFacet::Bible => "bible",
                PageProgressFacet::Outline => "outline",
                PageProgressFacet::Characters => "characters",
                PageProgressFacet::Chapters => "chapters",
                PageProgressFacet::Audit => "audit",
                PageProgressFacet::Truth => "truth",
                PageProgressFacet::Cover => "cover",
            })
            .collect();
        assert_eq!(
            rust_facets, golden_facets,
            "PageProgressFacet 闭集与 golden 漂移"
        );

        // 3. 全部 28 页中英文基础抬头逐字一致
        let page_headers = golden["allPageBaseHeaders"]
            .as_array()
            .expect("allPageBaseHeaders array");
        assert_eq!(page_headers.len(), 28);
        for item in page_headers {
            let page_id = item["pageId"].as_str().unwrap();
            let ctx = normalize_page_context(Some(&serde_json::json!({ "pageId": page_id })))
                .unwrap()
                .unwrap();
            assert_eq!(
                format_page_context_header(&ctx, true),
                item["zh"].as_str().unwrap(),
                "zh base header mismatch for {page_id}"
            );
            assert_eq!(
                format_page_context_header(&ctx, false),
                item["en"].as_str().unwrap(),
                "en base header mismatch for {page_id}"
            );
        }

        // 4. 合法归一化 + 流式 JSON 解析同构 + 双语抬头
        for case in golden["validCases"].as_array().expect("validCases array") {
            let name = case["name"].as_str().unwrap();
            let input = &case["input"];
            let normalized = normalize_page_context(Some(input))
                .unwrap_or_else(|e| panic!("valid case `{name}` failed: {e}"));
            let input_json = serde_json::to_string(input).unwrap();
            let streamed = normalize_page_context_json(&input_json)
                .unwrap_or_else(|e| panic!("streamed valid case `{name}` failed: {e}"));
            assert_eq!(
                normalized, streamed,
                "value vs streamed mismatch for `{name}`"
            );

            let expected = &case["expected"];
            if expected.is_null() {
                assert!(normalized.is_none(), "case `{name}` expected None");
                continue;
            }
            let ctx = normalized.expect("expected Some(PageContext)");
            assert_eq!(
                serde_json::to_value(ctx).unwrap(),
                *expected,
                "normalized json mismatch for `{name}`"
            );
            assert_eq!(
                format_page_context_header(&ctx, true),
                case["headerZh"].as_str().unwrap(),
                "headerZh mismatch for `{name}`"
            );
            assert_eq!(
                format_page_context_header(&ctx, false),
                case["headerEn"].as_str().unwrap(),
                "headerEn mismatch for `{name}`"
            );
        }

        // 5. 非法输入拒收（Value 通道与流式通道双双拒收）
        for case in golden["invalidCases"]
            .as_array()
            .expect("invalidCases array")
        {
            let name = case["name"].as_str().unwrap();
            let input = &case["input"];
            assert!(
                normalize_page_context(Some(input)).is_err(),
                "invalid case `{name}` unexpectedly accepted by normalize_page_context"
            );
            let input_json = serde_json::to_string(input).unwrap();
            assert!(
                normalize_page_context_json(&input_json).is_err(),
                "invalid case `{name}` unexpectedly accepted by normalize_page_context_json"
            );
        }
    }

    #[test]
    fn write_header_appends_without_touching_prefix() {
        let mut prompt = String::from("STABLE_PREFIX_LINE");
        let ctx = PageContext {
            page_id: StudioPageId::Chapter,
            chapter_number: Some(12),
            anchor: Some(PageAnchor {
                from_line: 10,
                to_line: 25,
            }),
            progress: Some(PageProgressSummary {
                total_chapters: 30,
                completed_facets: Some(CompletedFacets::from_slice(&[
                    PageProgressFacet::Chapters,
                    PageProgressFacet::Bible,
                ])),
            }),
        };
        prompt.push_str("\n\n");
        write_page_context_header(&mut prompt, &ctx, true);
        assert!(prompt.starts_with("STABLE_PREFIX_LINE\n\n[页面上下文]"));
        assert!(prompt.ends_with("｜当前进度：30 章（已完成：世界观设定、正文）"));
    }

    #[test]
    fn streamed_parser_accepts_json_escaped_keys() {
        let raw = r#"{"\u0070ageId":"chapter","chapterNumber":3,"anchor":{"\u0066romLine":2,"toLine":5},"progress":{"\u0074otalChapters":8,"completedFacets":["outline"]}}"#;
        let parsed = normalize_page_context_json(raw).unwrap().unwrap();
        assert_eq!(parsed.page_id, StudioPageId::Chapter);
        assert_eq!(parsed.chapter_number, Some(3));
        assert_eq!(
            parsed.anchor,
            Some(PageAnchor {
                from_line: 2,
                to_line: 5,
            })
        );
        assert_eq!(
            parsed.progress,
            Some(PageProgressSummary {
                total_chapters: 8,
                completed_facets: Some(CompletedFacets::from_slice(&[PageProgressFacet::Outline])),
            })
        );
    }
}
