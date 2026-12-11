//! 词法检索内核（LocalSearchIndex，241 号）。
//!
//! 移植自 `packages/core/src/retrieval/local-search.ts`（284 行）：
//! SQLite FTS5 投影（external-content 表 + 触发器同步）+ BM25 排序
//! （title 权重 5.0 / body 1.0）+ 分词器（NFKC + word 分段 + 相邻汉字
//! bigram + 连字符复合词）。
//!
//! ## 移植差异备案
//! TS 用 `Intl.Segmenter`（ICU）做词边界——Rust 以
//! 521 号起换 icu_segmenter（与 TS Intl.Segmenter 同源 ICU 词典分词）；个别语种的分词粒度
//! 可能不同（分数不逐字一致），检索意图（top-k 相关排序）等价。
//! 消费面：use_skill 的 query 检索分支（240 号备案项）。

use std::path::Path;

use regex::Regex;
use rusqlite::{params, Connection};
use unicode_normalization::UnicodeNormalization;

/// 单条检索文档。对齐 TS `SearchDocument`。
#[derive(Debug, Clone)]
pub struct SearchDocument {
    pub id: String,
    pub scope: String,
    pub kind: String,
    pub source: String,
    pub title: String,
    pub body: String,
    /// 任意元数据（序列化进 metadata_json，命中时随 SearchHit 返回）。
    pub metadata: Option<serde_json::Value>,
}

/// 单条命中。对齐 TS `SearchHit`（score = -bm25，越大越相关）。
#[derive(Debug, Clone)]
pub struct SearchHit {
    pub id: String,
    pub kind: String,
    pub source: String,
    pub title: String,
    pub body: String,
    pub score: f64,
    pub metadata: Option<serde_json::Value>,
}

/// 检索选项（scope 恒必填；kinds 可选过滤；limit 1..=max_limit 默认 24；
/// max_limit 缺省取 SEARCH_LIMIT_CEILING=200——检索 API 面契约不变，深档
/// 记忆检索经调用方 max_limit 放行 400。R110 批二/1844 号）。
pub struct SearchOptions<'a> {
    pub scope: &'a str,
    pub kinds: &'a [String],
    pub limit: usize,
    pub max_limit: usize,
}

pub struct LocalSearchIndex {
    conn: Connection,
}

/// 并发写者锁等待上限（631 号）。rusqlite 0.32 在 `Connection::open` 内已默认
/// `sqlite3_busy_timeout(db, 5000)`（inner_connection.rs:119），此处显式声明为
/// 契约：防上游默认漂移，且与 TS 侧 `PRAGMA busy_timeout = 5000`（node:sqlite
/// 默认 0，须显式设置）同值对齐。
const BUSY_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(5000);

/// [`LocalSearchIndex::open_derived_with_isolation`] 的结果。
pub enum DerivedIndexOpen {
    /// 库健康，直接可用。
    Healthy(LocalSearchIndex),
    /// 旧库损坏已隔离、重开的是空库——调用方须做全量 `replace_scope` 重建。
    Rebuilt {
        index: LocalSearchIndex,
        /// 隔离后的旧库路径（隔离动作本身失败时 None）。
        isolated: Option<String>,
        /// 触发隔离的损坏类错误原文（诊断用）。
        error: String,
    },
}

impl LocalSearchIndex {
    /// `:memory:` 内存索引或文件索引（父目录自动创建）。
    ///
    /// 631 号：磁盘索引补齐 `journal_mode = WAL`——TS 构造函数已有而 Rust 缺失
    /// 的移植缺口（520 号移植磁盘索引时未镜像 pragma 面）。回滚日志模式下
    /// 读写互斥且崩溃安全性与 TS 不同；WAL 下检索面板读与 write_next 写不再互斥。
    pub fn new(path: &str) -> rusqlite::Result<Self> {
        if path != ":memory:" {
            if let Some(parent) = Path::new(path).parent() {
                let _ = std::fs::create_dir_all(parent);
            }
        }
        let conn = Connection::open(path)?;
        if path != ":memory:" {
            // 与 TS local-search.ts 对齐；失败容忍（只读介质等）。
            let _ = conn.pragma_update(None, "journal_mode", "WAL");
        }
        conn.busy_timeout(BUSY_TIMEOUT)?;
        let index = Self { conn };
        index.migrate()?;
        Ok(index)
    }

    /// 派生索引「打开即检」（R95/1733 号；1745 号设门）。
    ///
    /// 打开失败且错误属**损坏类**（`file is not a database` / `disk image is
    /// malformed` …）才处置：旧库连同 `-wal`/`-shm` 改名 `<原名>.corrupt-<毫秒>`
    /// （隔离不删除）后重开一次，重建由调用方的 `replace_scope` 全量写回完成。
    ///
    /// 非损坏类失败（`database is locked` / `disk I/O error` / `unable to open
    /// database file` …）**不隔离、原样返回错误**：库是健康的——`retrieval.db`
    /// 是多作用域共享索引（素材 + 每本书的章节全文），旧形态「任何打开失败即
    /// 隔离」会把瞬态故障（锁竞争、句柄耗尽、权限、只读介质）当成损坏，整本
    /// 索引被丢进永不清理的 `.corrupt-*` 文件，且隔离不删除=反复误判即无限累积。
    pub fn open_derived_with_isolation(
        path: &Path,
        now_ms: u64,
    ) -> rusqlite::Result<DerivedIndexOpen> {
        match Self::new(&path.to_string_lossy()) {
            Ok(index) => Ok(DerivedIndexOpen::Healthy(index)),
            Err(error) => {
                if !crate::utils::db_integrity::is_sqlite_corruption_message(&error.to_string()) {
                    return Err(error);
                }
                let isolated = crate::utils::db_integrity::isolate_derived_db(path, now_ms);
                let index = Self::new(&path.to_string_lossy())?;
                Ok(DerivedIndexOpen::Rebuilt {
                    index,
                    isolated,
                    error: error.to_string(),
                })
            }
        }
    }

    fn migrate(&self) -> rusqlite::Result<()> {
        // SQL 逐字对齐 TS migrate()。
        self.conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS retrieval_documents (
                rowid INTEGER PRIMARY KEY AUTOINCREMENT,
                document_id TEXT NOT NULL,
                scope TEXT NOT NULL,
                kind TEXT NOT NULL,
                source TEXT NOT NULL,
                title TEXT NOT NULL,
                body TEXT NOT NULL,
                title_tokens TEXT NOT NULL,
                body_tokens TEXT NOT NULL,
                metadata_json TEXT NOT NULL DEFAULT '{}',
                content_hash TEXT NOT NULL,
                updated_at TEXT NOT NULL DEFAULT (datetime('now')),
                UNIQUE(scope, document_id)
            );

            CREATE INDEX IF NOT EXISTS idx_retrieval_documents_scope_kind
              ON retrieval_documents(scope, kind);

            CREATE VIRTUAL TABLE IF NOT EXISTS retrieval_documents_fts USING fts5(
                title_tokens,
                body_tokens,
                content='retrieval_documents',
                content_rowid='rowid'
            );

            CREATE TRIGGER IF NOT EXISTS retrieval_documents_ai AFTER INSERT ON retrieval_documents BEGIN
                INSERT INTO retrieval_documents_fts(rowid, title_tokens, body_tokens)
                VALUES (new.rowid, new.title_tokens, new.body_tokens);
            END;

            CREATE TRIGGER IF NOT EXISTS retrieval_documents_ad AFTER DELETE ON retrieval_documents BEGIN
                INSERT INTO retrieval_documents_fts(retrieval_documents_fts, rowid, title_tokens, body_tokens)
                VALUES ('delete', old.rowid, old.title_tokens, old.body_tokens);
            END;

            CREATE TRIGGER IF NOT EXISTS retrieval_documents_au AFTER UPDATE ON retrieval_documents BEGIN
                INSERT INTO retrieval_documents_fts(retrieval_documents_fts, rowid, title_tokens, body_tokens)
                VALUES ('delete', old.rowid, old.title_tokens, old.body_tokens);
                INSERT INTO retrieval_documents_fts(rowid, title_tokens, body_tokens)
                VALUES (new.rowid, new.title_tokens, new.body_tokens);
            END;
            "#,
        )?;
        Ok(())
    }

    /// scope 内全量替换（hash 去重增改 + 消失 id 删除，事务）。
    ///
    /// 先比内容哈希、**只对变化的文档分词**：哈希只覆盖 kind/source/title/body/
    /// metadata，不含分词结果（分词是 title/body 的确定性函数）。此前先对全部
    /// 文档分词再比哈希——未变化文档的分词结果被整个丢掉。热路径（磁盘投影已
    /// 建、内容未变）单次检索仍要把整本书重新分词：实测 300 章 25 万次分配 /
    /// 32MB、约 20ms，与冷路径只差一次落库。Node 腿同形（2.0 基底同款），两腿
    /// 一起改。
    /// 增量同步单个作用域：仅对内容变化的文档做分词与 upsert。
    ///
    /// 1777 号 0GC 流式单遍重构：此前每次热路径都要预建 300 份 `document_hash` +
    /// `metadata_json` + `existing_rows` + 克隆整张 `existing_hashes`（共 ~1,500 次
    /// 堆分配）。现改：借用 `documents` 建 `incoming: HashMap<&str, usize>` → 流式读
    /// SQLite 行经 `row.get_ref` 借用 `document_id`/`content_hash` 与栈上 `[u8; 64]`
    /// 摘要比对（元数据用 `serde_json::to_writer` 直写 `Sha256` 零分配）→ 仅在真有
    /// 变更/删除时懒编译 `upsert`/`remove` 语句。无变化热路径仅 ~2 次容器分配。
    pub fn replace_scope(&self, scope: &str, documents: &[SearchDocument]) -> rusqlite::Result<()> {
        let mut incoming: std::collections::HashMap<&str, usize> =
            std::collections::HashMap::with_capacity(documents.len());
        for (idx, document) in documents.iter().enumerate() {
            // 同 id 重复出现时末条胜出（与原顺序循环逐条 upsert 的终态一致）。
            incoming.insert(document.id.as_str(), idx);
        }
        let mut matched = vec![false; documents.len()];
        let mut stale_ids: Vec<String> = Vec::new();

        self.conn.execute_batch("BEGIN IMMEDIATE")?;
        let upsert_result = (|| -> rusqlite::Result<()> {
            {
                let mut existing = self.conn.prepare(
                    "SELECT document_id, content_hash FROM retrieval_documents WHERE scope = ?",
                )?;
                let mut rows = existing.query(params![scope])?;
                while let Some(row) = rows.next()? {
                    let doc_id = row.get_ref(0)?.as_str()?;
                    let existing_hash = row.get_ref(1)?.as_str()?;
                    if let Some(&idx) = incoming.get(doc_id) {
                        let hash_hex = document_hash_hex(&documents[idx]);
                        if existing_hash.as_bytes() == &hash_hex[..] {
                            matched[idx] = true;
                        }
                    } else {
                        stale_ids.push(doc_id.to_string());
                    }
                }
            }

            let mut upsert: Option<rusqlite::Statement<'_>> = None;
            for (idx, document) in documents.iter().enumerate() {
                // 重复 id 只处理最后一条；已命中哈希直接跳过（零分词零写库）。
                if matched[idx] || incoming.get(document.id.as_str()) != Some(&idx) {
                    continue;
                }
                let stmt = match upsert.as_mut() {
                    Some(stmt) => stmt,
                    None => upsert.insert(self.conn.prepare(
                        r#"
                        INSERT INTO retrieval_documents (
                            document_id, scope, kind, source, title, body,
                            title_tokens, body_tokens, metadata_json, content_hash
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(scope, document_id) DO UPDATE SET
                            kind = excluded.kind,
                            source = excluded.source,
                            title = excluded.title,
                            body = excluded.body,
                            title_tokens = excluded.title_tokens,
                            body_tokens = excluded.body_tokens,
                            metadata_json = excluded.metadata_json,
                            content_hash = excluded.content_hash,
                            updated_at = datetime('now')
                        "#,
                    )?),
                };
                let hash_hex = document_hash_hex(document);
                let hash_str = std::str::from_utf8(&hash_hex).unwrap_or("");
                let metadata_json = document
                    .metadata
                    .as_ref()
                    .and_then(|meta| serde_json::to_string(meta).ok());
                let (title_tokens, body_tokens) = tokenize_document_fields(document);
                stmt.execute(params![
                    document.id.as_str(),
                    scope,
                    document.kind.as_str(),
                    document.source.as_str(),
                    document.title.as_str(),
                    document.body.as_str(),
                    title_tokens.as_str(),
                    body_tokens.as_str(),
                    metadata_json.as_deref().unwrap_or("{}"),
                    hash_str,
                ])?;
            }

            if !stale_ids.is_empty() {
                let mut remove = self.conn.prepare(
                    "DELETE FROM retrieval_documents WHERE scope = ? AND document_id = ?",
                )?;
                for stale_id in &stale_ids {
                    remove.execute(params![scope, stale_id.as_str()])?;
                }
            }
            Ok(())
        })();

        match upsert_result {
            Ok(()) => self.conn.execute_batch("COMMIT")?,
            Err(error) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                return Err(error);
            }
        }
        Ok(())
    }

    /// BM25 检索（score = -bm25；越大越相关）。
    pub fn search(&self, query: &str, options: &SearchOptions<'_>) -> Vec<SearchHit> {
        const SEARCH_SQL_NO_KINDS: &str = r#"
            SELECT
                d.document_id AS id,
                d.kind,
                d.source,
                d.title,
                d.body,
                bm25(retrieval_documents_fts, 5.0, 1.0) AS rank,
                d.metadata_json AS metadataJson
            FROM retrieval_documents_fts
            JOIN retrieval_documents d ON d.rowid = retrieval_documents_fts.rowid
            WHERE retrieval_documents_fts MATCH ?
              AND d.scope = ?
            ORDER BY rank ASC, d.document_id ASC
            LIMIT ?
            "#;

        let Some(match_query) = build_match_query(query) else {
            return Vec::new();
        };
        let limit = options.limit.clamp(1, options.max_limit.max(1)) as i64;

        let map_row = |row: &rusqlite::Row<'_>| -> rusqlite::Result<SearchHit> {
            let metadata: Option<serde_json::Value> = row
                .get_ref("metadataJson")?
                .as_str()
                .ok()
                .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
                .filter(|value| !value.is_null());
            Ok(SearchHit {
                id: row.get("id")?,
                kind: row.get("kind")?,
                source: row.get("source")?,
                title: row.get("title")?,
                body: row.get("body")?,
                // SQLite FTS5 bm25() 越小越相关 → 取负为分数。
                score: -row.get::<_, f64>("rank")?,
                metadata,
            })
        };

        if options.kinds.is_empty() {
            let mut statement = match self.conn.prepare(SEARCH_SQL_NO_KINDS) {
                Ok(statement) => statement,
                Err(_) => return Vec::new(),
            };
            let rows = statement.query_map(params![match_query, options.scope, limit], map_row);
            return match rows {
                Ok(rows) => rows.collect::<Result<Vec<_>, _>>().unwrap_or_default(),
                Err(_) => Vec::new(),
            };
        }

        let placeholders = options
            .kinds
            .iter()
            .map(|_| "?")
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            r#"
            SELECT
                d.document_id AS id,
                d.kind,
                d.source,
                d.title,
                d.body,
                bm25(retrieval_documents_fts, 5.0, 1.0) AS rank,
                d.metadata_json AS metadataJson
            FROM retrieval_documents_fts
            JOIN retrieval_documents d ON d.rowid = retrieval_documents_fts.rowid
            WHERE retrieval_documents_fts MATCH ?
              AND d.scope = ? AND d.kind IN ({placeholders})
            ORDER BY rank ASC, d.document_id ASC
            LIMIT ?
            "#
        );
        let mut statement = match self.conn.prepare(&sql) {
            Ok(statement) => statement,
            Err(_) => return Vec::new(),
        };
        let mut bind_params: Vec<rusqlite::types::Value> =
            Vec::with_capacity(options.kinds.len() + 3);
        bind_params.push(rusqlite::types::Value::Text(match_query));
        bind_params.push(rusqlite::types::Value::Text(options.scope.to_string()));
        for kind in options.kinds {
            bind_params.push(rusqlite::types::Value::Text(kind.clone()));
        }
        bind_params.push(rusqlite::types::Value::Integer(limit));
        let rows = statement.query_map(rusqlite::params_from_iter(bind_params.iter()), map_row);
        match rows {
            // 行级错误与查询级错误都按 TS 语义吞掉返回空集（检索是尽力而为面）。
            Ok(rows) => rows.collect::<Result<Vec<_>, _>>().unwrap_or_default(),
            Err(_) => Vec::new(),
        }
    }

    pub fn close(self) {}
}

struct Sha256Writer<'a>(&'a mut sha2::Sha256);

impl std::io::Write for Sha256Writer<'_> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        use sha2::Digest;
        self.0.update(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// 内容哈希（kind/source/title/body/metadata_json，`\0` 分隔——与 TS `normalizeDocument`
/// 的 `createHash("sha256")` 同输入同摘要）。1777 号 0GC：metadata 经 `to_writer` 直写
/// 哈希器、摘要编进栈上 `[u8; 64]` ASCII 十六进制数组，全程零堆分配。
fn document_hash_hex(document: &SearchDocument) -> [u8; 64] {
    use sha2::{Digest, Sha256};
    const HEX: &[u8; 16] = b"0123456789abcdef";

    let mut hasher = Sha256::new();
    for part in [
        document.kind.as_str(),
        document.source.as_str(),
        document.title.as_str(),
        document.body.as_str(),
    ] {
        hasher.update(part.as_bytes());
        hasher.update([0u8]);
    }
    match document.metadata.as_ref() {
        Some(meta) => {
            if serde_json::to_writer(Sha256Writer(&mut hasher), meta).is_err() {
                hasher.update(b"{}");
            }
        }
        None => hasher.update(b"{}"),
    }
    hasher.update([0u8]);
    let digest = hasher.finalize();
    let mut out = [0u8; 64];
    for (i, &byte) in digest.iter().enumerate() {
        out[i * 2] = HEX[(byte >> 4) as usize];
        out[i * 2 + 1] = HEX[(byte & 0x0f) as usize];
    }
    out
}

/// 仅对**内容变了**的文档调用（分词，免去 id/kind/source/title/body 五字段克隆）。
fn tokenize_document_fields(document: &SearchDocument) -> (String, String) {
    #[cfg(test)]
    NORMALIZED_DOCUMENTS.with(|count| count.set(count.get() + 1));
    (
        tokenize_search_text(&document.title).join(" "),
        tokenize_search_text(&document.body).join(" "),
    )
}

// 测试用：`normalize_document`（= 真正分词）的累计次数——证明未变化的文档不再
// 被分词。按线程计（`replace_scope` 在调用线程上同步执行；同模块的其它测试并行
// 跑时互不干扰）。
#[cfg(test)]
thread_local! {
    static NORMALIZED_DOCUMENTS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// `tokenizeSearchText`：NFKC + lower → word 分段（word-like 过滤 +
/// Latin/数字单字符丢弃）→ 相邻汉字 bigram 追加 → 连字符复合词追加。
pub fn tokenize_search_text(text: &str) -> Vec<String> {
    use icu_segmenter::WordSegmenter;
    use std::sync::OnceLock;
    // 521 号：换 icu_segmenter WordSegmenter（compiled data）——与 TS
    // Intl.Segmenter 同源 ICU 词典分词（中文复合词整词切出），替换
    // 「Han 强制单字 + bigram」近似；token 序列一致后 BM25 的 tf/df 与
    // 长度归一化才可比（差分器实证双端分数/边缘命中此前系统性漂移）。
    static SEGMENTER: OnceLock<icu_segmenter::WordSegmenterBorrowed<'static>> = OnceLock::new();
    let segmenter = SEGMENTER.get_or_init(|| WordSegmenter::new_auto(Default::default()));
    let normalized: String = text.nfkc().collect::<String>().to_lowercase();
    let mut tokens: Vec<String> = Vec::new();
    // Item=(边界, 边界前片段 WordType)——滑动窗口还原片段（官方示例同式）。
    let breaks: Vec<(usize, icu_segmenter::options::WordType)> = segmenter
        .segment_str(&normalized)
        .iter_with_word_type()
        .collect();
    for window in breaks.windows(2) {
        let (start, _) = window[0];
        let (end, word_type) = window[1];
        if !word_type.is_word_like() {
            continue;
        }
        let token = normalized[start..end].trim();
        if token.is_empty() {
            continue;
        }
        if is_ascii_word(token) && token.chars().count() < 2 {
            continue;
        }
        tokens.push(token.to_string());
    }
    let segmented_count = tokens.len();
    for index in 0..segmented_count.saturating_sub(1) {
        let left = &tokens[index];
        let right = &tokens[index + 1];
        if is_single_han(left) && is_single_han(right) {
            tokens.push(format!("{left}{right}"));
        }
    }
    for m in hyphen_compound_re().find_iter(&normalized) {
        tokens.push(m.as_str().to_string());
    }
    tokens
}

fn is_ascii_word(token: &str) -> bool {
    token
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn is_single_han(token: &str) -> bool {
    let mut chars = token.chars();
    matches!(chars.next(), Some(c) if ('\u{4e00}'..='\u{9fff}').contains(&c))
        && chars.next().is_none()
}

fn hyphen_compound_re() -> &'static Regex {
    static R: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    R.get_or_init(|| Regex::new(r"[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)+").expect("compound regex"))
}

/// `buildMatchQuery`：去重取 64 词 → `"tok"` OR 连接；空 → None。
pub fn build_match_query(query: &str) -> Option<String> {
    let mut seen = std::collections::HashSet::new();
    let tokens: Vec<String> = tokenize_search_text(query)
        .into_iter()
        .filter(|token| seen.insert(token.clone()))
        .take(64)
        .collect();
    if tokens.is_empty() {
        return None;
    }
    Some(
        tokens
            .iter()
            .map(|token| format!("\"{}\"", token.replace('"', "\"\"")))
            .collect::<Vec<_>>()
            .join(" OR "),
    )
}

/// 分段结果。对齐 TS `MarkdownSearchSegment`（偏移为字符数）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MarkdownSearchSegment {
    pub heading: String,
    pub body: String,
    pub char_start: usize,
    pub char_end: usize,
}

/// `splitMarkdownForSearch`：空行分块（块内无空行）、标题块只继承 heading
/// 不产段；偏移为字符数。
pub fn split_markdown_for_search(markdown: &str) -> Vec<MarkdownSearchSegment> {
    let heading_re = heading_line_re();
    let mut segments: Vec<MarkdownSearchSegment> = Vec::new();
    let mut heading = String::new();

    // 按空行边界切块（TS 惰性正则 `\n\s*\n` 的等价语义：段内无空行），
    // 并记录块首字符偏移。
    let mut char_offset = 0usize;
    let mut current: Option<(usize, String)> = None;
    for line in markdown.split_inclusive('\n') {
        let is_blank = line.trim().is_empty();
        if is_blank {
            if let Some((start, raw)) = current.take() {
                push_segment(&mut segments, &mut heading, heading_re, start, &raw);
            }
        } else {
            match &mut current {
                // 块内保留原始行（含换行）——TS 段 body 为行 join。
                Some((_, raw)) => raw.push_str(line),
                None => current = Some((char_offset, line.to_string())),
            }
        }
        char_offset += line.chars().count();
    }
    if let Some((start, raw)) = current.take() {
        push_segment(&mut segments, &mut heading, heading_re, start, &raw);
    }
    segments
}

fn push_segment(
    segments: &mut Vec<MarkdownSearchSegment>,
    heading: &mut String,
    heading_re: &Regex,
    start: usize,
    raw: &str,
) {
    let body = raw.trim();
    if body.is_empty() {
        return;
    }
    if let Some(caps) = heading_re.captures(body) {
        if let Some(m) = caps.get(1) {
            *heading = m.as_str().trim().to_string();
        }
        return;
    }
    segments.push(MarkdownSearchSegment {
        heading: heading.clone(),
        body: body.to_string(),
        char_start: start,
        char_end: start + raw.chars().count(),
    });
}

fn heading_line_re() -> &'static Regex {
    static R: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    // TS `body.match(/^#{1,6}\s+(.+)$/,)`（无 m 标志）：多行块的首行标题
    // 判定失败（$ 需串尾）→ 整块保留为段；仅「纯单行标题块」被跳过。
    R.get_or_init(|| Regex::new(r"^#{1,6}\s+(.+?)\s*$").expect("heading regex"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc(id: &str, title: &str, body: &str) -> SearchDocument {
        SearchDocument {
            id: id.to_string(),
            scope: "skill:combat".to_string(),
            kind: "skill-reference".to_string(),
            source: format!("{id}.md"),
            title: title.to_string(),
            body: body.to_string(),
            metadata: None,
        }
    }

    #[test]
    fn fts5_available_and_search_roundtrip() {
        // bundled SQLite 启用 FTS5 的前提验证 + 基本检索往返。
        let index = LocalSearchIndex::new(":memory:").expect("index");
        index
            .replace_scope(
                "skill:combat",
                &[
                    doc("d1", "布局", "开篇要建立核心冲突与人物压力。"),
                    doc("d2", "对白", "对白要短，避免书面语。"),
                ],
            )
            .unwrap();

        let hits = index.search(
            "开篇 核心冲突",
            &SearchOptions {
                scope: "skill:combat",
                kinds: &[],
                limit: 4,
                max_limit: crate::utils::context_tier::SEARCH_LIMIT_CEILING,
            },
        );
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "d1");
        assert!(hits[0].score > 0.0, "score = -bm25 应为正");

        // 空查询 / 无命中。
        assert!(index
            .search(
                "",
                &SearchOptions {
                    scope: "skill:combat",
                    kinds: &[],
                    limit: 4,
                    max_limit: crate::utils::context_tier::SEARCH_LIMIT_CEILING,
                }
            )
            .is_empty());
        assert!(index
            .search(
                "完全不相关词汇组合",
                &SearchOptions {
                    scope: "skill:combat",
                    kinds: &[],
                    limit: 4,
                    max_limit: crate::utils::context_tier::SEARCH_LIMIT_CEILING,
                }
            )
            .is_empty());
    }

    /// 未变化的文档不再被分词：内容哈希在分词之前算，只有哈希变了的文档才走
    /// `normalize_document`。此前每次 `replace_scope` 都把全部文档重新分词——
    /// 热路径（磁盘投影已建）单次检索 = 整本书重分词。
    #[test]
    fn replace_scope_tokenizes_only_changed_documents() {
        let tokenized = || NORMALIZED_DOCUMENTS.with(std::cell::Cell::get);
        let index = LocalSearchIndex::new(":memory:").unwrap();
        let docs = vec![
            doc("d1", "布局", "开篇要建立核心冲突与人物压力。"),
            doc("d2", "对白", "对白要短，避免书面语。"),
            doc("d3", "伏笔", "伏笔要在后文兑现。"),
        ];
        let start = tokenized();
        index.replace_scope("skill:combat", &docs).unwrap();
        assert_eq!(tokenized() - start, 3, "首次建索引：每篇分词一次");

        // 同一批文档原样再来一次（热路径）：零分词。
        index.replace_scope("skill:combat", &docs).unwrap();
        assert_eq!(tokenized() - start, 3, "未变化的文档不得重新分词");

        // 只改一篇 + 新增一篇、顺序打乱：只分词这两篇。
        let mut changed = docs.clone();
        changed[1].body = "对白要再短一点。".to_string();
        changed.swap(0, 2);
        changed.push(doc("d4", "节奏", "张弛要有度。"));
        index.replace_scope("skill:combat", &changed).unwrap();
        assert_eq!(tokenized() - start, 5, "只分词变化的与新增的");

        // 元数据变了也算变（哈希覆盖 metadata）。
        let mut with_metadata = changed.clone();
        with_metadata[0].metadata = Some(serde_json::json!({ "note": "x" }));
        index.replace_scope("skill:combat", &with_metadata).unwrap();
        assert_eq!(tokenized() - start, 6, "元数据变化要被哈希覆盖");

        // 检索面不受影响：改过的正文可检索到，旧正文检索不到。
        let hits = |query: &str| {
            let found = index.search(
                query,
                &SearchOptions {
                    scope: "skill:combat",
                    kinds: &[],
                    limit: 10,
                    max_limit: crate::utils::context_tier::SEARCH_LIMIT_CEILING,
                },
            );
            found.into_iter().map(|hit| hit.id).collect::<Vec<_>>()
        };
        assert_eq!(hits("再短一点"), vec!["d2"]);
        assert!(hits("避免书面语").is_empty(), "旧正文应已被替换");
        assert!(hits("兑现").iter().all(|id| id == "d3"));
    }

    #[test]
    fn replace_scope_removes_missing_ids() {
        let index = LocalSearchIndex::new(":memory:").unwrap();
        index
            .replace_scope("s", &[doc("a", "A", "内容甲"), doc("b", "B", "内容乙")])
            .unwrap();
        // 二次替换只剩 a → b 被删除。
        index
            .replace_scope("s", &[doc("a", "A2", "内容甲更新")])
            .unwrap();
        let hits = index.search(
            "内容",
            &SearchOptions {
                scope: "s",
                kinds: &[],
                limit: 10,
                max_limit: crate::utils::context_tier::SEARCH_LIMIT_CEILING,
            },
        );
        assert!(hits.iter().all(|hit| hit.id == "a"), "{hits:?}");
    }

    #[test]
    fn split_markdown_segments_and_heading_inheritance() {
        let markdown = "# 手册\n\n## 布局机制\n\n正文甲。\n\n延续段。\n\n## 对白\n\n正文乙。\n";
        let segments = split_markdown_for_search(markdown);
        let headings: Vec<&str> = segments.iter().map(|s| s.heading.as_str()).collect();
        assert_eq!(headings, vec!["布局机制", "布局机制", "对白"]);
        assert_eq!(segments[0].body, "正文甲。");
        // 标题块自身不产段，正文块继承标题。
        assert_eq!(segments[1].body, "延续段。");
    }

    #[test]
    fn tokenize_han_bigrams_and_hyphen_compounds() {
        let tokens = tokenize_search_text("核心冲突 core-hook");
        assert!(tokens.contains(&"core-hook".to_string()), "{tokens:?}");
    }

    #[test]
    // 521 号：icu_segmenter 词典分词——中文复合词整词切出（与 TS Intl.Segmenter
    // 一致），bigram 仅在 ICU 切出相邻单字时补位（如无词典覆盖的人名）。
    fn tokenize_icu_dictionary_words() {
        let tokens = tokenize_search_text("核心冲突 core-hook");
        assert!(tokens.contains(&"核心".to_string()), "{tokens:?}");
        assert!(tokens.contains(&"冲突".to_string()), "{tokens:?}");
        assert!(!tokens.contains(&"心冲".to_string()), "{tokens:?}");

        // 「苏檀」不在 ICU 词典 → 单字序列 + bigram 补位（与 TS 同行为）。
        let tokens = tokenize_search_text("苏檀 碎镜");
        assert!(tokens.contains(&"苏檀".to_string()), "{tokens:?}");
        assert!(tokens.contains(&"碎镜".to_string()), "{tokens:?}");
        assert!(tokens.contains(&"檀碎".to_string()), "{tokens:?}");
    }

    /// 631 号：磁盘索引 journal_mode=WAL 契约（TS 构造函数已有而 Rust 此前缺失
    /// 的移植缺口——本仓可证伪位：旧码返回 "delete"）。WAL 下检索面板读与
    /// write_next 的 replace_scope 写不再互斥，且崩溃安全性与 TS 对齐。
    #[test]
    fn disk_index_runs_in_wal_mode() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("wal.db");
        let index = LocalSearchIndex::new(path.to_str().unwrap()).unwrap();
        let mode: String = index
            .conn
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .unwrap();
        assert_eq!(mode, "wal");
        // busy_timeout 契约值（rusqlite 默认即 5000，显式声明防上游漂移；
        // TS 侧 node:sqlite 默认 0——同值断言在 core __tests__/sqlite-pragmas.test.ts）。
        let timeout: i64 = index
            .conn
            .query_row("PRAGMA busy_timeout", [], |row| row.get(0))
            .unwrap();
        assert_eq!(timeout, 5000);
    }

    /// 631 号：并发写者应等待 busy_timeout 而非瞬时 SQLITE_BUSY 失败。
    /// 契约测试：rusqlite 0.32 默认即 5000ms（inner_connection.rs:119），旧码同样
    /// 通过——本测试锁「打开+migrate+replace_scope 全链在他人持锁窗口内不死、
    /// 锁释放后完成」的形态，防未来默认漂移。TS 侧（node:sqlite 默认 0）的
    /// 可证伪位在 core __tests__/sqlite-pragmas.test.ts。
    #[test]
    fn concurrent_writer_waits_instead_of_failing_busy() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("busy.db");
        // 预建索引：migrate 完成后再进入持锁窗口。
        {
            let index = LocalSearchIndex::new(path.to_str().unwrap()).unwrap();
            index
                .replace_scope("skill:combat", &[doc("a", "A", "内容甲")])
                .unwrap();
        }
        // A 连接持写锁（与生产 replace_scope 同款 BEGIN IMMEDIATE）。
        let blocker = Connection::open(&path).unwrap();
        blocker.execute_batch("BEGIN IMMEDIATE").unwrap();

        let path_str = path.to_str().unwrap().to_string();
        let writer = std::thread::spawn(move || {
            let index = LocalSearchIndex::new(&path_str)
                .expect("打开（migrate 写事务）应在 busy_timeout 内等待而非瞬时失败");
            index
                .replace_scope("skill:combat", &[doc("b", "B", "内容乙")])
                .expect("锁释放后的 replace_scope 应成功");
        });

        // 写者应在持锁窗口内等待（而非带 busy 错误死亡），锁释放后完成。
        std::thread::sleep(std::time::Duration::from_millis(300));
        blocker.execute_batch("COMMIT").unwrap();
        drop(blocker);
        writer.join().expect("并发写者应在锁释放后完成");
    }

    // ── 1745 号：派生索引「打开即检」的设门 ──────────────────────────────
    //
    // R95 旧形态：任何打开失败都隔离重建。`retrieval.db` 是多作用域共享索引，
    // 瞬态/环境性失败（本例=文件不可读 → unable to open database file）会把
    // 一本健康索引丢进 `.corrupt-*`。设门后：损坏类才隔离，其余原样报错。

    /// 健康库 + 非损坏类打开失败：不得隔离，库与内容原样保留。
    #[cfg(unix)]
    #[test]
    fn derived_open_does_not_isolate_on_non_corruption_failure() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("retrieval.db");
        let path_text = path.to_string_lossy().to_string();
        let index = LocalSearchIndex::new(&path_text).unwrap();
        index
            .replace_scope(
                "chapters:b1",
                &[doc("chapter:1", "Title", "snowblade body")],
            )
            .unwrap();
        drop(index);

        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).unwrap();
        let outcome = LocalSearchIndex::open_derived_with_isolation(&path, 1_000);
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();

        assert!(outcome.is_err(), "非损坏类失败须原样返回错误（不隔离）");
        assert!(path.is_file(), "健康库不得被改名隔离");
        let corrupt_files: Vec<String> = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|name| name.contains(".corrupt-"))
            .collect();
        assert!(
            corrupt_files.is_empty(),
            "不得产生隔离文件: {corrupt_files:?}"
        );
        // 内容完好——另一作用域的索引数据没有被丢。
        let index = LocalSearchIndex::new(&path_text).unwrap();
        let hits = index.search(
            "snowblade",
            &SearchOptions {
                scope: "chapters:b1",
                kinds: &[],
                limit: 10,
                max_limit: crate::utils::context_tier::SEARCH_LIMIT_CEILING,
            },
        );
        assert_eq!(hits.len(), 1);
    }

    /// 真损坏（非数据库字节）：隔离旧库（含附属文件，隔离不删除）后重开空库。
    #[test]
    fn derived_open_isolates_and_rebuilds_on_corruption() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("retrieval.db");
        std::fs::write(&path, b"this is definitely not a sqlite database").unwrap();
        std::fs::write(dir.path().join("retrieval.db-wal"), b"stale-wal").unwrap();

        let outcome = LocalSearchIndex::open_derived_with_isolation(&path, 1_000).unwrap();
        let DerivedIndexOpen::Rebuilt {
            index,
            isolated,
            error,
        } = outcome
        else {
            panic!("损坏库须走隔离重建");
        };
        let isolated = isolated.expect("旧库须被改名隔离");
        // 1000 的 base36 = "RS"（与 db_integrity 的 isolated_db_path 同形）。
        assert!(
            isolated.ends_with("retrieval.db.corrupt-RS"),
            "隔离名形态: {isolated}"
        );
        assert!(std::path::Path::new(&isolated).is_file(), "隔离不删除");
        // 旧附属文件不得原样留在库位：重开的新库有自己的（合法）-wal/-shm，
        // 故断言「不是那份陈旧内容」。
        if let Ok(bytes) = std::fs::read(dir.path().join("retrieval.db-wal")) {
            assert_ne!(bytes, b"stale-wal", "陈旧 WAL 不得留在库位");
        }
        assert!(error.contains("not a database"), "{error}");
        // 重开的是空库且可写可查（重建由调用方 replace_scope 完成）。
        index
            .replace_scope(
                "chapters:b1",
                &[doc("chapter:1", "Title", "snowblade body")],
            )
            .unwrap();
        let hits = index.search(
            "snowblade",
            &SearchOptions {
                scope: "chapters:b1",
                kinds: &[],
                limit: 10,
                max_limit: crate::utils::context_tier::SEARCH_LIMIT_CEILING,
            },
        );
        assert_eq!(hits.len(), 1);
    }

    /// R110 批二/1844 号：max_limit 参数面——缺省 200 契约不变；调用方放大
    /// 上限（深档 400）时放行超过 200 的窗口。
    #[test]
    fn search_respects_caller_max_limit() {
        let index = LocalSearchIndex::new(":memory:").unwrap();
        let documents: Vec<SearchDocument> = (0..250)
            .map(|i| doc(&format!("d{i}"), "标题", &format!("雪刃 第{i}回 内容")))
            .collect();
        index.replace_scope("scope-x", &documents).unwrap();
        let options = |limit: usize, max_limit: usize| SearchOptions {
            scope: "scope-x",
            kinds: &[],
            limit,
            max_limit,
        };
        // 缺省语义（调用方不放大）：limit 400 也被 200 上限钳住。
        assert_eq!(
            index
                .search(
                    "雪刃",
                    &options(400, crate::utils::context_tier::SEARCH_LIMIT_CEILING)
                )
                .len(),
            200
        );
        // 调用方放大（深档）：400 放行（文档只有 250 份 → 得 250）。
        assert_eq!(index.search("雪刃", &options(400, 400)).len(), 250);
        // max_limit 不放大时维持 1..=200 既有契约（检索 API 面不传即不变）。
        assert_eq!(
            index
                .search(
                    "雪刃",
                    &options(100, crate::utils::context_tier::SEARCH_LIMIT_CEILING)
                )
                .len(),
            100
        );
    }
}
