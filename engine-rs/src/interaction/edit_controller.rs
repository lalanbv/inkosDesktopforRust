//! 编辑事务控制器（edit-controller）。
//!
//! 移植自 `packages/core/src/interaction/edit-controller.ts` 的执行路径：
//! chapter-replace（REST `PUT /books/:id/chapters/:num` 与版本恢复）、
//! entity-rename 与 chapter-local-edit（89 号：agent-tools 书会话确定性
//! 编辑工具族可达）。事务原子性与 TS 同款：版本归档先于正文覆写，索引
//! 标记在落盘后回写。
//!
//! 暂缓件（仅规划面/其余工具路径可达，随后续轮次）：truth-file-edit、
//! focus-edit、planEditTransaction 规划面、chapter-rewrite。

use std::path::{Path, PathBuf};

use regex::Regex;
use serde::Serialize;
use std::sync::OnceLock;

use crate::models::chapter::{ChapterMeta, ChapterStatus};
// 1585 号：私有 utf16_len 副本删除——「JS parity 基准」必须单源，双实现
// 将来漂移即静默分歧（同名私有 fn 遮蔽 glob 引用的同族形态）。
use crate::state::chapter_workspace::{archive_chapter_version, ChapterVersionSource};
use crate::state::manager::StateManager;
use crate::state::store::FsStateStore;
use crate::utils::language::utf16_len;

/// 事务执行结果。对齐 TS `ExecutedEditTransaction`（camelCase 序列化；
/// chapterNumber 仅章级事务存在——entity-rename 无此键）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutedEditTransaction {
    pub transaction_type: &'static str,
    pub book_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chapter_number: Option<u32>,
    pub touched_files: Vec<String>,
    pub review_required: bool,
    pub summary: String,
}

/// `chapter-replace` 事务：归档旧稿 → 覆写正文 → 清 runtime 工件 →
/// 索引标记 audit-failed 待人工复核。
///
/// 对齐 TS `executeChapterReplace`。`now_millis` / `now_iso` 由调用方注入
/// （版本 id 与索引 updatedAt 共用同一时刻）。
pub async fn execute_chapter_replace(
    state: &StateManager,
    book_id: &str,
    chapter_number: u32,
    full_text: &str,
    version_source: ChapterVersionSource,
    now_millis: i64,
    now_iso: &str,
) -> Result<ExecutedEditTransaction, String> {
    let trimmed = full_text.trim();
    if trimmed.is_empty() {
        return Err("Chapter replacement requires fullText.".to_string());
    }
    let root = state.book_dir(book_id);
    let chapter_path = find_chapter_path(&root, chapter_number).await?;
    let previous_content = tokio::fs::read_to_string(&chapter_path)
        .await
        .map_err(|e| e.to_string())?;

    let book_dir = root.to_string_lossy().into_owned();
    let archived = archive_chapter_version(
        &FsStateStore,
        &book_dir,
        chapter_number,
        &previous_content,
        version_source,
        now_millis,
        now_iso,
    )
    .await
    .map_err(|e| e.to_string())?;

    let normalized = if trimmed.ends_with('\n') {
        trimmed.to_string()
    } else {
        format!("{trimmed}\n")
    };
    crate::utils::atomic_file_set::write_file_atomic(&chapter_path, &normalized)
        .await
        .map_err(|e| e.to_string())?;
    let removed_runtime_files = clear_chapter_runtime_files(&root, chapter_number).await;

    let index = state
        .load_chapter_index(book_id)
        .await
        .map_err(|e| e.to_string())?;
    // R104 批一：approved 判定必须在 manual-review 标记覆盖状态前快照
    // （标记把目标章状态覆写为 audit-failed）。
    let pre_status_index = index.clone();
    // R51/1653 号：日产出账本——编辑保存记 wordCount 净变化（Δ≠0；结构
    // 操作/纯保存零变化不记，施工图 §2.2）。
    let previous_word_count = index
        .iter()
        .find(|meta| meta.number == chapter_number)
        .map_or(0, |meta| i64::from(meta.word_count));
    let new_word_count = rough_chapter_length(trimmed);
    let updated_index = mark_chapter_for_manual_review(
        index,
        chapter_number,
        MANUAL_REPLACEMENT_ISSUE,
        new_word_count,
        now_iso,
    );
    state
        .save_chapter_index(book_id, &updated_index)
        .await
        .map_err(|e| e.to_string())?;
    // R104 批一/1805 号：已定稿（approved）被替换 → 版本历史「已被替换的
    // 定稿」标签边车；入口拦截 → 高影响差集落未处理清单边车（人工保存/
    // 版本恢复/代理整章替换三入口经本事务自动全覆盖）。注意旧稿状态判定
    // 用 updated_index 无效（状态已被标记覆盖）——approved 判定必须在
    // 标记前快照；此处传 updated_index 仅作检索面下游章集合（number 全集
    // 不变，status 无关）。
    record_approved_superseded(&root, chapter_number, &pre_status_index, &archived.id).await;
    record_chapter_impact(
        &root,
        i64::from(chapter_number),
        &previous_content,
        &normalized,
        &updated_index,
        now_iso,
    )
    .await;
    crate::utils::writing_log::record_word_count_delta(
        &root,
        chapter_number,
        previous_word_count,
        new_word_count as i64,
        now_iso,
    )
    .await;

    let chapter_rel = chapter_path
        .strip_prefix(&root)
        .unwrap_or(&chapter_path)
        .to_string_lossy()
        .into_owned();
    Ok(ExecutedEditTransaction {
        transaction_type: "chapter-replace",
        book_id: book_id.to_string(),
        chapter_number: Some(chapter_number),
        touched_files: [
            vec![chapter_rel],
            removed_runtime_files,
            vec!["chapters/index.json".to_string()],
        ]
        .concat(),
        review_required: true,
        summary: format!("Replaced chapter {chapter_number} and marked it for review."),
    })
}

/// TS `markChapterForManualReview` 的固定提示文案。
pub const MANUAL_REPLACEMENT_ISSUE: &str =
    "Manual chapter replacement requires review before continuation.";

/// chapter-local-edit 的复核提示文案（TS 逐字）。
pub const MANUAL_TEXT_EDIT_ISSUE: &str = "Manual text edit requires review before continuation.";

/// `entity-rename` 事务：全库内容替换 + 文件重命名规划。对齐 TS
/// `executeEntityRename`——snapshots/点目录不可改写（冻结历史与废弃稿）；
/// 重命名目标含路径分隔符即拒（LLM 供给边界）；碰撞在写入前中止。
pub async fn execute_entity_rename(
    state: &StateManager,
    book_id: &str,
    old_value: &str,
    new_value: &str,
) -> Result<ExecutedEditTransaction, String> {
    if new_value.contains('/') || new_value.contains('\\') {
        return Err(format!(
            "Invalid rename target \"{new_value}\": entity names cannot contain path separators."
        ));
    }
    let root = state.book_dir(book_id);
    let files = collect_editable_files(&root).await;
    let planned_renames = plan_entity_file_renames(&root, &files, old_value, new_value).await?;
    let matcher = Regex::new(&regex::escape(old_value)).map_err(|e| e.to_string())?;
    // 插入序去重集合（对齐 JS Set 的 touched 语义）。
    let mut touched: Vec<String> = Vec::new();

    for file_path in &files {
        let content = tokio::fs::read_to_string(file_path)
            .await
            .map_err(|e| e.to_string())?;
        let next_content = matcher
            .replace_all(&content, regex::NoExpand(new_value))
            .into_owned();
        if next_content == content {
            continue;
        }
        crate::utils::atomic_file_set::write_file_atomic(file_path, &next_content)
            .await
            .map_err(|e| e.to_string())?;
        let relative = file_path
            .strip_prefix(&root)
            .unwrap_or(file_path)
            .to_string_lossy()
            .into_owned();
        if !touched.contains(&relative) {
            touched.push(relative);
        }
    }

    for planned in &planned_renames {
        tokio::fs::rename(&planned.from_abs, &planned.to_abs)
            .await
            .map_err(|e| e.to_string())?;
        touched.retain(|entry| entry != &planned.from_rel);
        if !touched.contains(&planned.to_rel) {
            touched.push(planned.to_rel.clone());
        }
    }

    if touched.is_empty() {
        return Err(format!(
            "No occurrences of \"{old_value}\" were found in \"{book_id}\"."
        ));
    }

    let rename_note = if planned_renames.is_empty() {
        String::new()
    } else {
        format!(
            " ({} file{} renamed on disk)",
            planned_renames.len(),
            if planned_renames.len() == 1 { "" } else { "s" }
        )
    };
    Ok(ExecutedEditTransaction {
        transaction_type: "entity-rename",
        book_id: book_id.to_string(),
        chapter_number: None,
        summary: format!(
            "Renamed {old_value} to {new_value} across {} files{rename_note}.",
            touched.len()
        ),
        touched_files: touched,
        review_required: false,
    })
}

/// `chapter-local-edit` 事务：三级目标替换（精确 → 弹性空白 → 近似段落）→
/// 归档 → 覆写 → 清 runtime → 索引标记复核。对齐 TS `executeChapterLocalEdit`。
pub async fn execute_chapter_local_edit(
    state: &StateManager,
    book_id: &str,
    chapter_number: u32,
    target_text: &str,
    replacement_text: &str,
    now_millis: i64,
    now_iso: &str,
) -> Result<ExecutedEditTransaction, String> {
    if target_text.is_empty() {
        return Err("Chapter-local edits require targetText and replacementText.".to_string());
    }
    let root = state.book_dir(book_id);
    let chapter_path = find_chapter_path(&root, chapter_number).await?;
    let content = tokio::fs::read_to_string(&chapter_path)
        .await
        .map_err(|e| e.to_string())?;
    let next_content = replace_chapter_target_text(&content, target_text, replacement_text);
    if next_content == content {
        return Err(format!(
            "Target text was not found in chapter {chapter_number}."
        ));
    }

    let book_dir = root.to_string_lossy().into_owned();
    archive_chapter_version(
        &FsStateStore,
        &book_dir,
        chapter_number,
        &content,
        ChapterVersionSource::Agent,
        now_millis,
        now_iso,
    )
    .await
    .map_err(|e| e.to_string())?;
    crate::utils::atomic_file_set::write_file_atomic(&chapter_path, &next_content)
        .await
        .map_err(|e| e.to_string())?;
    let removed_runtime_files = clear_chapter_runtime_files(&root, chapter_number).await;

    let index = state
        .load_chapter_index(book_id)
        .await
        .map_err(|e| e.to_string())?;
    // R51/1653 号：日产出账本（同 chapter-replace 写点语义）。
    let previous_word_count = index
        .iter()
        .find(|meta| meta.number == chapter_number)
        .map_or(0, |meta| i64::from(meta.word_count));
    let new_word_count = rough_chapter_length(&next_content);
    let updated_index = mark_chapter_for_manual_review(
        index,
        chapter_number,
        MANUAL_TEXT_EDIT_ISSUE,
        new_word_count,
        now_iso,
    );
    state
        .save_chapter_index(book_id, &updated_index)
        .await
        .map_err(|e| e.to_string())?;
    crate::utils::writing_log::record_word_count_delta(
        &root,
        chapter_number,
        previous_word_count,
        new_word_count as i64,
        now_iso,
    )
    .await;

    let chapter_rel = chapter_path
        .strip_prefix(&root)
        .unwrap_or(&chapter_path)
        .to_string_lossy()
        .into_owned();
    Ok(ExecutedEditTransaction {
        transaction_type: "chapter-local-edit",
        book_id: book_id.to_string(),
        chapter_number: Some(chapter_number),
        touched_files: [
            vec![chapter_rel],
            removed_runtime_files,
            vec!["chapters/index.json".to_string()],
        ]
        .concat(),
        review_required: true,
        summary: format!("Patched chapter {chapter_number} and marked it for review."),
    })
}

/// 可编辑文件收集：递归遍历；snapshots 与点目录（如 chapters/.trash）跳过
/// （冻结历史与废弃稿不可改写）；仅 .md/.json/.ya?ml/.txt。对齐 TS
/// `collectEditableFiles`（缺目录静默为空）。
async fn collect_editable_files(dir: &Path) -> Vec<PathBuf> {
    let Ok(mut entries) = tokio::fs::read_dir(dir).await else {
        return Vec::new();
    };
    let mut files = Vec::new();
    while let Ok(Some(entry)) = entries.next_entry().await {
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        if entry.file_type().await.map(|t| t.is_dir()).unwrap_or(false) {
            if name == "snapshots" || name.starts_with('.') {
                continue;
            }
            files.extend(Box::pin(collect_editable_files(&path)).await);
            continue;
        }
        let lower = name.to_lowercase();
        if lower.ends_with(".md")
            || lower.ends_with(".json")
            || lower.ends_with(".yaml")
            || lower.ends_with(".yml")
            || lower.ends_with(".txt")
        {
            files.push(path);
        }
    }
    files
}

struct PlannedFileRename {
    from_abs: PathBuf,
    to_abs: PathBuf,
    from_rel: String,
    to_rel: String,
}

/// 文件重命名规划：文件名含旧名 → 全替换为新名；目标已存在即整体中止
/// （避免内容半重写）。对齐 TS `planEntityFileRenames`。
async fn plan_entity_file_renames(
    root: &Path,
    files: &[PathBuf],
    old_value: &str,
    new_value: &str,
) -> Result<Vec<PlannedFileRename>, String> {
    let mut planned = Vec::new();
    for file_path in files {
        let base = file_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        if !base.contains(old_value) {
            continue;
        }
        let next_base = base.replace(old_value, new_value);
        if next_base == base {
            continue;
        }
        let to_abs = file_path
            .parent()
            .map(|parent| parent.join(&next_base))
            .unwrap_or_else(|| PathBuf::from(&next_base));
        if tokio::fs::metadata(&to_abs).await.is_ok() {
            let from_rel = file_path
                .strip_prefix(root)
                .unwrap_or(file_path)
                .to_string_lossy()
                .into_owned();
            return Err(format!(
                "Cannot rename \"{from_rel}\" to \"{next_base}\": a file with that name already exists."
            ));
        }
        planned.push(PlannedFileRename {
            from_rel: file_path
                .strip_prefix(root)
                .unwrap_or(file_path)
                .to_string_lossy()
                .into_owned(),
            to_rel: to_abs
                .strip_prefix(root)
                .unwrap_or(&to_abs)
                .to_string_lossy()
                .into_owned(),
            from_abs: file_path.clone(),
            to_abs,
        });
    }
    Ok(planned)
}

/// 三级目标替换：精确子串全替换 → 弹性空白正则 → 近似段落定位。
/// 对齐 TS `replaceChapterTargetText`。
fn replace_chapter_target_text(content: &str, target_text: &str, replacement_text: &str) -> String {
    if content.contains(target_text) {
        return content.replace(target_text, replacement_text);
    }
    if let Some(pattern) = flexible_whitespace_pattern(target_text) {
        if pattern.is_match(content) {
            return pattern
                .replace_all(content, regex::NoExpand(replacement_text))
                .into_owned();
        }
    }
    replace_approximate_paragraph(content, target_text, replacement_text)
}

/// 弹性空白：目标按空白切分 ≥2 段时以 `\s+` 连接（全局匹配）。
fn flexible_whitespace_pattern(target_text: &str) -> Option<regex::Regex> {
    let parts: Vec<&str> = target_text.split_whitespace().collect();
    if parts.len() < 2 {
        return None;
    }
    let pattern = parts
        .iter()
        .map(|part| regex::escape(part))
        .collect::<Vec<_>>()
        .join(r"\s+");
    regex::Regex::new(&pattern).ok()
}

/// 近似段落定位（目标定位器，非语义改写引擎）：归一化 NFKC+lower+仅留
/// 字母数字；段长 ≥24 且在目标 0.35x–3x 之间；dice 二元组相似度阈值
/// 0.72（高分 0.86 或领先 0.06）。对齐 TS `replaceApproximateParagraph`。
fn replace_approximate_paragraph(
    content: &str,
    target_text: &str,
    replacement_text: &str,
) -> String {
    let target = normalize_approximate_text(target_text);
    let target_len = utf16_len(&target);
    if target_len < 24 {
        return content.to_string();
    }

    let mut best: Option<(usize, usize, f64)> = None;
    let mut second_best_score = 0.0f64;
    for (start, end) in paragraph_spans(content) {
        let raw = &content[start..end];
        let normalized = normalize_approximate_text(raw);
        let normalized_len = utf16_len(&normalized);
        if normalized_len < 24 {
            continue;
        }
        let normalized_len_f = normalized_len as f64;
        if normalized_len_f < target_len as f64 * 0.35 || normalized_len_f > target_len as f64 * 3.0
        {
            continue;
        }
        let score = approximate_text_score(&target, &normalized);
        match &best {
            None => best = Some((start, end, score)),
            Some((_, _, best_score)) if score > *best_score => {
                second_best_score = *best_score;
                best = Some((start, end, score));
            }
            Some((_, _, best_score)) if score > second_best_score && score <= *best_score => {
                second_best_score = score;
            }
            _ => {}
        }
    }

    let Some((start, end, best_score)) = best else {
        return content.to_string();
    };
    if best_score < 0.72 || (best_score < 0.86 && best_score - second_best_score < 0.06) {
        return content.to_string();
    }
    format!("{}{replacement_text}{}", &content[..start], &content[end..])
}

/// 段落切分：复刻 JS `/\S[\s\S]*?(?=\n\s*\n|$)/g`——每段自首个非空白
/// 字符起，至其后最早的空白行边界或文本末尾（惰性 + 前瞻的等价手写）。
fn paragraph_spans(content: &str) -> Vec<(usize, usize)> {
    let mut spans = Vec::new();
    let mut cursor = 0usize;
    while let Some(offset) = content[cursor..].find(|c: char| !c.is_whitespace()) {
        let start = cursor + offset;
        // find_at 需字符边界：跨过段首字符（JS 惰性量词最少消费一个 \S）。
        let after_start = start + content[start..].chars().next().map_or(1, char::len_utf8);
        let end = blank_line_re()
            .find_at(content, after_start)
            .map(|m| m.start())
            .unwrap_or(content.len());
        spans.push((start, end));
        if end >= content.len() {
            break;
        }
        cursor = end;
    }
    spans
}

fn blank_line_re() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"\n\s*\n").expect("blank line regex"))
}

fn normalize_approximate_text(text: &str) -> String {
    use unicode_normalization::UnicodeNormalization;
    let normalized: String = text.nfkc().collect();
    normalized
        .to_lowercase()
        .chars()
        .filter(|c| c.is_alphabetic() || c.is_numeric())
        .collect()
}

fn approximate_text_score(target: &str, candidate: &str) -> f64 {
    if candidate.contains(target) || target.contains(candidate) {
        let left = utf16_len(target) as f64;
        let right = utf16_len(candidate) as f64;
        return left.min(right) / left.max(right);
    }
    dice_coefficient(&to_bigrams(target), &to_bigrams(candidate))
}

fn to_bigrams(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() < 2 {
        return chars.iter().map(|c| c.to_string()).collect();
    }
    chars
        .windows(2)
        .map(|w| format!("{}{}", w[0], w[1]))
        .collect()
}

fn dice_coefficient(left: &[String], right: &[String]) -> f64 {
    if left.is_empty() || right.is_empty() {
        return 0.0;
    }
    let mut counts: std::collections::HashMap<&str, i64> = std::collections::HashMap::new();
    for item in left {
        *counts.entry(item.as_str()).or_insert(0) += 1;
    }
    let mut overlap = 0i64;
    for item in right {
        if let Some(count) = counts.get_mut(item.as_str()) {
            if *count <= 0 {
                continue;
            }
            *count -= 1;
            overlap += 1;
        }
    }
    (2.0 * overlap as f64) / (left.len() + right.len()) as f64
}

/// 定位章节文件：`chapters/{NNNN}_*.md`（前缀必须带下划线，对齐 TS
/// `findChapterPath` 的 `startsWith(\`${padded}_\`)`；未命中 → 错误文案逐字）。
/// 定位待编辑章文件。对齐 TS `findChapterPath`（683 号起走 682 数值等值单一事实源）。
/// 845 号：此前 `starts_with("{:04}_")` 严格正典前缀为漏网端口偏移——legacy 连字符 /
/// 非 4 位章在 TS 端可改、Rust 端 "not found"；归一到 `resolve_chapter_file`（数值等值 +
/// 正典优先），双形态下与索引重建 / 详情读侧改同一文件。
async fn find_chapter_path(root: &Path, chapter_number: u32) -> Result<PathBuf, String> {
    let chapters_dir = root.join("chapters");
    match crate::state::chapter_filename::resolve_chapter_file(&chapters_dir, chapter_number).await
    {
        Some(file) => Ok(chapters_dir.join(file)),
        None => Err(format!("Chapter {chapter_number} not found.")),
    }
}

/// 清除 `story/runtime/chapter-NNNN.*` 工件（保留 user-brief），返回书内
/// 相对路径列表。对齐 TS `clearChapterRuntimeFiles`（unlink 失败静默）。
async fn clear_chapter_runtime_files(root: &Path, chapter_number: u32) -> Vec<String> {
    let padded = format!("{chapter_number:04}");
    let prefix = format!("chapter-{padded}.");
    // 作者持久数据不随章替换清除（R103/1800 审查轮：批注是作者数据而非写作
    // 管线交接物——正文修改恰是失锚高发场景，「失锚不清除」语义要求批注在
    // 保存后幸存；user-brief 同类先例）。候选边车同族幸存（R103 批二/1802：
    // 候选是作者可见的评审状态，正文变化由采纳路由的 basedOnHash 409 守卫
    // 兜底，静默删除与「保存删光批注」同类）。
    let keep = [
        format!("{prefix}user-brief.md"),
        format!("{prefix}annotations.json"),
        format!("{prefix}annotation-candidates.json"),
        // R103 批三/1803：回收站边车同族幸存（删除的批注可恢复——静默
        // 删除与 1800「保存删光批注」同类）。
        format!("{prefix}annotation-trash.json"),
        // R104 批一/1805：「已被替换的定稿」标签边车第四次同族补行（版本
        // 历史展示数据，章替换后仍需展示；版本 id 集合不受正文重写影响）。
        format!("{prefix}approved-superseded.json"),
    ];
    let runtime_dir = root.join("story").join("runtime");
    let mut removed = Vec::new();
    if let Ok(mut entries) = tokio::fs::read_dir(&runtime_dir).await {
        while let Ok(Some(entry)) = entries.next_entry().await {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with(&prefix) && !keep.contains(&name) {
                let _ = tokio::fs::remove_file(entry.path()).await;
                removed.push(format!("story/runtime/{name}"));
            }
        }
    }
    removed
}

// ── R104 批一/1805 号：定稿重开影响清单（深化三 §3.2 + 深化四 §5.3 启发档）──

/// 读书内文件（缺失/失败兜空串）。
async fn read_book_text(root: &Path, relative: &str) -> String {
    tokio::fs::read_to_string(root.join(relative))
        .await
        .unwrap_or_default()
}

/// 读盘上五类依据 + 对差集实体逐下游章正文命中注入检索面 → 影响清单计算
/// （预览端点与入口拦截共用）。R104 批三/1808 号：精确档指纹表组装提到
/// 差集判定之前——批二时差集空早退返回 None，纯润色一字之变的过期派生物
/// 被吞（只活在纯函数 golden 向量里，到不了 UI/拦截面）；差集空时只读
/// 名册+信息差+结构化状态指纹面（不扫下游章正文——那是差集驱动的面），
/// 无过期派生物才维持零条目放行。对齐 TS `computeChapterImpactPreview`。
pub async fn compute_chapter_impact_preview(
    root: &Path,
    chapter_number: i64,
    old_content: &str,
    new_content: &str,
    index: &[ChapterMeta],
) -> Option<crate::utils::impact_analysis::ImpactAnalysisResult> {
    let roster_markdown = read_book_text(root, "story/entity_roster.md").await;
    // 原始名册（含 registeredAt/sourceFingerprint）供精确档指纹表使用。
    let roster_entities = crate::utils::entity_roster::parse_entity_roster(&roster_markdown);
    let entities: Vec<crate::utils::impact_analysis::ImpactEntityRef> = roster_entities
        .iter()
        .map(|entity| crate::utils::impact_analysis::ImpactEntityRef {
            name: entity.name.clone(),
            aliases: entity.aliases.clone(),
        })
        .collect();
    let old_hits = crate::utils::impact_analysis::entity_hit_names(old_content, &entities);
    let new_hits = crate::utils::impact_analysis::entity_hit_names(new_content, &entities);
    let added: Vec<String> = new_hits
        .iter()
        .filter(|n| !old_hits.contains(n))
        .cloned()
        .collect();
    let removed: Vec<String> = old_hits
        .iter()
        .filter(|n| !new_hits.contains(n))
        .cloned()
        .collect();
    // 原始 InfoGapEntry（含 sourceFingerprint）保留到 info_gaps_raw 供精确档指纹表。
    let info_gaps_raw: Vec<crate::utils::info_gap_ledger::InfoGapEntry> =
        crate::utils::info_gap_ledger::parse_info_gaps_markdown(
            &read_book_text(root, "story/info_gaps.md").await,
        );
    let info_gaps: Vec<crate::utils::impact_analysis::ImpactInfoGapRef> = info_gaps_raw
        .iter()
        .map(|gap| crate::utils::impact_analysis::ImpactInfoGapRef {
            id: gap.id.clone(),
            registered_at: gap.registered_at,
            keywords: gap.keywords.clone(),
        })
        .collect();

    // 精确档（R104 批二/1807 号）：派生记录指纹表——结构化状态真源优先
    // （story/state/*.json；缺失时落回启发档）。指纹失配基准=新稿指纹。
    let mut derivatives: Vec<crate::utils::impact_analysis::ImpactDerivativeRef> = Vec::new();
    if let Ok(snapshot) = crate::state::runtime_state_store::load_runtime_state_snapshot(
        &crate::state::store::FsStateStore,
        &root.to_string_lossy(),
    )
    .await
    {
        for fact in &snapshot.current_state.facts {
            derivatives.push(crate::utils::impact_analysis::ImpactDerivativeRef {
                kind: crate::utils::impact_analysis::ImpactDerivativeKind::Fact,
                source_chapter: i64::from(fact.source_chapter),
                source_fingerprint: fact.source_fingerprint.clone(),
                identity: format!("{} {} {}", fact.subject, fact.predicate, fact.object),
            });
        }
        for hook in &snapshot.hooks.hooks {
            derivatives.push(crate::utils::impact_analysis::ImpactDerivativeRef {
                kind: crate::utils::impact_analysis::ImpactDerivativeKind::Hook,
                source_chapter: if hook.last_advanced_chapter > 0 {
                    i64::from(hook.last_advanced_chapter)
                } else {
                    i64::from(hook.start_chapter)
                },
                source_fingerprint: hook.source_fingerprint.clone(),
                identity: hook.hook_id.clone(),
            });
        }
        for row in &snapshot.chapter_summaries.rows {
            derivatives.push(crate::utils::impact_analysis::ImpactDerivativeRef {
                kind: crate::utils::impact_analysis::ImpactDerivativeKind::Summary,
                source_chapter: i64::from(row.chapter),
                source_fingerprint: row.source_fingerprint.clone(),
                identity: row.chapter.to_string(),
            });
        }
    }
    for gap in &info_gaps_raw {
        derivatives.push(crate::utils::impact_analysis::ImpactDerivativeRef {
            kind: crate::utils::impact_analysis::ImpactDerivativeKind::InfoGap,
            source_chapter: gap.registered_at,
            source_fingerprint: gap.source_fingerprint.clone(),
            identity: gap.id.clone(),
        });
    }
    for entity in &roster_entities {
        derivatives.push(crate::utils::impact_analysis::ImpactDerivativeRef {
            kind: crate::utils::impact_analysis::ImpactDerivativeKind::Roster,
            source_chapter: entity.registered_at,
            source_fingerprint: entity.source_fingerprint.clone(),
            identity: entity.name.clone(),
        });
    }

    if added.is_empty() && removed.is_empty() {
        // 纯润色路径：差集门输入面留空（不读 current_state/pending_hooks/
        // chapter_summaries、不扫下游章正文），只算精确档。
        let input = crate::utils::impact_analysis::ImpactAnalysisInput {
            chapter_number,
            old_content: old_content.to_string(),
            new_content: new_content.to_string(),
            entities,
            facts: Vec::new(),
            hooks: Vec::new(),
            info_gaps: Vec::new(),
            summaries: Vec::new(),
            search_hits: Vec::new(),
            derivatives,
            derivative_current_fingerprint: Some(
                crate::interaction::chapter_structure::content_fingerprint(new_content),
            ),
        };
        let stale_only = crate::utils::impact_analysis::compute_impact_analysis(&input);
        return if stale_only.stale_derivatives.is_empty() {
            None
        } else {
            Some(stale_only)
        };
    }

    // 检索命中注入（施工图「检索命中由调用方注入」）：对差集实体逐下游章
    // 正文做字面命中。
    let chapters_dir = root.join("chapters");
    let mut search_hits: Vec<crate::utils::impact_analysis::ImpactSearchHit> = Vec::new();
    for meta in index {
        let number = i64::from(meta.number);
        if number <= chapter_number {
            continue;
        }
        let Some(file_name) =
            crate::state::chapter_filename::resolve_chapter_file(&chapters_dir, meta.number).await
        else {
            continue;
        };
        let Ok(text) = tokio::fs::read_to_string(chapters_dir.join(&file_name)).await else {
            continue;
        };
        let matches: Vec<String> = added
            .iter()
            .chain(removed.iter())
            .filter(|name| text.contains(name.as_str()))
            .cloned()
            .collect();
        if !matches.is_empty() {
            search_hits.push(crate::utils::impact_analysis::ImpactSearchHit {
                chapter: number,
                matches,
            });
        }
    }

    let facts: Vec<crate::utils::impact_analysis::ImpactFact> =
        crate::utils::story_markdown::parse_current_state_facts(
            &read_book_text(root, "story/current_state.md").await,
            chapter_number,
        )
        .into_iter()
        .map(|fact| crate::utils::impact_analysis::ImpactFact {
            subject: fact.subject,
            predicate: fact.predicate,
            object: fact.object,
            valid_from_chapter: fact.valid_from_chapter,
            valid_until_chapter: fact.valid_until_chapter,
            source_chapter: fact.source_chapter,
        })
        .collect();
    let hooks: Vec<crate::utils::impact_analysis::ImpactHookRecord> =
        crate::utils::story_markdown::parse_pending_hooks_markdown(
            &read_book_text(root, "story/pending_hooks.md").await,
        )
        .into_iter()
        .map(|hook| crate::utils::impact_analysis::ImpactHookRecord {
            hook_id: hook.hook_id,
            start_chapter: i64::from(hook.start_chapter),
            last_advanced_chapter: i64::from(hook.last_advanced_chapter),
        })
        .collect();
    let summaries: Vec<crate::utils::impact_analysis::ImpactSummaryRow> =
        crate::utils::story_markdown::parse_chapter_summaries_markdown(
            &read_book_text(root, "story/chapter_summaries.md").await,
        )
        .into_iter()
        .map(|summary| crate::utils::impact_analysis::ImpactSummaryRow {
            chapter: summary.chapter,
            characters: summary.characters,
            hook_activity: summary.hook_activity,
            events: summary.events,
        })
        .collect();

    let input = crate::utils::impact_analysis::ImpactAnalysisInput {
        chapter_number,
        old_content: old_content.to_string(),
        new_content: new_content.to_string(),
        entities,
        facts,
        hooks,
        info_gaps,
        summaries,
        search_hits,
        derivatives,
        derivative_current_fingerprint: Some(
            crate::interaction::chapter_structure::content_fingerprint(new_content),
        ),
    };
    Some(crate::utils::impact_analysis::compute_impact_analysis(
        &input,
    ))
}

/// 入口拦截：差集非空（高影响）或精确档过期派生物非空时把影响清单 upsert
/// 进未处理清单边车 `story/runtime/impact-notices.json`（按被改章覆盖）。
/// chapter-replace 事务统一拦截 → 人工保存/版本恢复/代理整章替换三入口自动
/// 全覆盖；修订/重写链在各自回写段另挂。R104 批三/1808 号：纯润色一字之变
/// 的过期派生物（差集空+stale 非空）同样落账——approve/resync 自动消项才有
/// 对象，UI 折叠区可见。审计面 best-effort：清单落盘失败不 fail 保存事务
/// （writing_log 同族）。对齐 TS `recordChapterImpact`。
pub(crate) async fn record_chapter_impact(
    root: &Path,
    chapter_number: i64,
    old_content: &str,
    new_content: &str,
    index: &[ChapterMeta],
    now_iso: &str,
) {
    let result: Result<(), String> = async {
        let Some(analysis) =
            compute_chapter_impact_preview(root, chapter_number, old_content, new_content, index)
                .await
        else {
            return Ok(());
        };
        if !analysis.high_impact && analysis.stale_derivatives.is_empty() {
            return Ok(());
        }
        let notices_raw = read_book_text(root, "story/runtime/impact-notices.json").await;
        let file = crate::utils::impact_analysis::parse_impact_notices_file(&notices_raw);
        let next = crate::utils::impact_analysis::upsert_impact_notice(
            &file,
            crate::utils::impact_analysis::ImpactNotice {
                source_chapter: chapter_number,
                created_at: now_iso.to_string(),
                high_impact: analysis.high_impact,
                entity_delta: analysis.entity_delta,
                entries: analysis.entries,
                stale_derivatives: analysis.stale_derivatives,
            },
        );
        let serialized = format!(
            "{}\n",
            serde_json::to_string_pretty(&next).map_err(|e| e.to_string())?
        );
        let runtime_dir = root.join("story").join("runtime");
        tokio::fs::create_dir_all(&runtime_dir)
            .await
            .map_err(|e| e.to_string())?;
        crate::utils::atomic_file_set::write_file_atomic(
            &runtime_dir.join(crate::utils::impact_analysis::IMPACT_NOTICES_FILE_NAME),
            &serialized,
        )
        .await
        .map_err(|e| e.to_string())?;
        Ok(())
    }
    .await;
    if let Err(error) = result {
        tracing::debug!(target: "edit_controller", error = %error, "impact notices upsert skipped (best-effort)");
    }
}

/// 「已被替换的定稿」标签（深化三 §3.2.5）：替换前盘上章状态为 approved
/// 时，把本次归档的版本 id 记入 `chapter-NNNN.approved-superseded.json`
/// 边车（版本来源枚举不变，只做展示层标签）。best-effort。
async fn record_approved_superseded(
    root: &Path,
    chapter_number: u32,
    index: &[ChapterMeta],
    version_id: &str,
) {
    let result: Result<(), String> = async {
        let approved = index
            .iter()
            .find(|meta| meta.number == chapter_number)
            .is_some_and(|meta| meta.status == ChapterStatus::Approved);
        if !approved {
            return Ok(());
        }
        let chapter_i64 = i64::from(chapter_number);
        let raw = read_book_text(
            root,
            &crate::utils::impact_analysis::approved_superseded_relative_path(chapter_i64),
        )
        .await;
        let file = crate::utils::impact_analysis::parse_approved_superseded_file(&raw, chapter_i64);
        let next =
            crate::utils::impact_analysis::append_approved_superseded_version(&file, version_id);
        let serialized = format!(
            "{}\n",
            serde_json::to_string_pretty(&next).map_err(|e| e.to_string())?
        );
        let runtime_dir = root.join("story").join("runtime");
        tokio::fs::create_dir_all(&runtime_dir)
            .await
            .map_err(|e| e.to_string())?;
        crate::utils::atomic_file_set::write_file_atomic(
            &runtime_dir
                .join(crate::utils::impact_analysis::approved_superseded_file_name(chapter_i64)),
            &serialized,
        )
        .await
        .map_err(|e| e.to_string())?;
        Ok(())
    }
    .await;
    if let Err(error) = result {
        tracing::debug!(target: "edit_controller", error = %error, "approved superseded tag skipped (best-effort)");
    }
}

/// 索引标记：状态 → audit-failed、updatedAt、wordCount 覆写、去重后追加
/// `[warning] {issue}`。对齐 TS `markChapterForManualReview`。
fn mark_chapter_for_manual_review(
    index: Vec<ChapterMeta>,
    chapter_number: u32,
    issue: &str,
    word_count: u32,
    now_iso: &str,
) -> Vec<ChapterMeta> {
    index
        .into_iter()
        .map(|mut chapter| {
            if chapter.number == chapter_number {
                chapter.status = ChapterStatus::AuditFailed;
                chapter.updated_at = now_iso.to_string();
                chapter.word_count = word_count;
                chapter
                    .audit_issues
                    .retain(|existing| !existing.contains(issue));
                chapter.audit_issues.push(format!("[warning] {issue}"));
            }
            chapter
        })
        .collect()
}

/// 粗略字数：剥 frontmatter（首个 `---...---` 块）与标题行，去全部空白后
/// 按 UTF-16 码元计数。对齐 TS `roughChapterLength`。
fn rough_chapter_length(content: &str) -> u32 {
    let stripped = frontmatter_re().replacen(content, 1, "");
    let stripped = heading_line_re().replace_all(&stripped, "");
    let compacted: String = stripped.chars().filter(|c| !c.is_whitespace()).collect();
    compacted.encode_utf16().count() as u32
}

fn frontmatter_re() -> &'static Regex {
    // TS: /^---[\s\S]*?---\s*/m（非全局，仅替换首个匹配）
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"(?m)^---[\s\S]*?---\s*").expect("frontmatter regex"))
}

fn heading_line_re() -> &'static Regex {
    // TS: /^#{1,6}\s+.*$/gm
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| Regex::new(r"(?m)^#{1,6}\s+.*$").expect("heading regex"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state(root: &Path) -> StateManager {
        StateManager::new(root.to_path_buf())
    }

    async fn fixture(root: &Path) {
        let book = root.join("books").join("b1");
        tokio::fs::create_dir_all(book.join("chapters"))
            .await
            .unwrap();
        tokio::fs::create_dir_all(book.join("story").join("runtime"))
            .await
            .unwrap();
        tokio::fs::write(
            book.join("chapters").join("0003_Demo.md"),
            "# 第3章 旧稿\n\n旧正文。",
        )
        .await
        .unwrap();
        tokio::fs::write(
            book.join("story")
                .join("runtime")
                .join("chapter-0003.plan.md"),
            "plan",
        )
        .await
        .unwrap();
        tokio::fs::write(
            book.join("story")
                .join("runtime")
                .join("chapter-0003.user-brief.md"),
            "brief",
        )
        .await
        .unwrap();
        // R103 批一/1800 审查轮：批注边车是作者持久数据，清理须保留。
        tokio::fs::write(
            book.join("story")
                .join("runtime")
                .join("chapter-0003.annotations.json"),
            r#"{"version":1,"revision":1,"chapter":3,"items":[]}"#,
        )
        .await
        .unwrap();
        // R103 批二/1802：候选边车同族幸存（作者可见评审状态；正文变化由
        // 采纳路由 basedOnHash 409 守卫兜底）。
        tokio::fs::write(
            book.join("story")
                .join("runtime")
                .join("chapter-0003.annotation-candidates.json"),
            r#"{"version":1,"revision":1,"chapter":3,"basedOnHash":"0123456789abcdef","createdAt":"2026-12-07T00:00:00.000Z","blocks":[]}"#,
        )
        .await
        .unwrap();
        tokio::fs::write(
            book.join("chapters").join("index.json"),
            r#"[{"number":3,"title":"Demo","status":"ready-for-review","wordCount":4,"createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z","auditIssues":[],"lengthWarnings":[]}]"#,
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn find_chapter_path_accepts_legacy_forms_and_prefers_canonical() {
        // 845 号：此前严格 `{:04}_` 前缀——legacy 连字符 / 非 4 位章 TS 可改、Rust "not found"。
        let dir = tempfile::tempdir().unwrap();
        let book = dir.path().join("books").join("b1");
        let chapters = book.join("chapters");
        tokio::fs::create_dir_all(&chapters).await.unwrap();
        tokio::fs::write(chapters.join("0002-Legacy.md"), "legacy")
            .await
            .unwrap();
        tokio::fs::write(chapters.join("7_Import.md"), "import")
            .await
            .unwrap();
        tokio::fs::write(chapters.join("0001-Old.md"), "old")
            .await
            .unwrap();
        tokio::fs::write(chapters.join("0001_New.md"), "new")
            .await
            .unwrap();

        assert_eq!(
            find_chapter_path(&book, 2).await.unwrap(),
            chapters.join("0002-Legacy.md")
        );
        assert_eq!(
            find_chapter_path(&book, 7).await.unwrap(),
            chapters.join("7_Import.md")
        );
        // 双形态：正典 `_` 胜出（与索引重建 / 详情读侧同一文件），不按 read_dir 顺序。
        assert_eq!(
            find_chapter_path(&book, 1).await.unwrap(),
            chapters.join("0001_New.md")
        );
        // 前缀碰撞根除：7 不误配 0007x；缺章 → Err。
        assert!(find_chapter_path(&book, 70).await.is_err());
        assert!(find_chapter_path(&book, 9).await.is_err());
    }

    #[tokio::test]
    async fn replaces_archives_marks_and_clears_runtime() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        fixture(&root).await;
        let result = execute_chapter_replace(
            &state(&root),
            "b1",
            3,
            "# 第3章 新稿\n\n人工修改后的正文。",
            ChapterVersionSource::Manual,
            1_782_864_000_000,
            "2026-07-01T00:00:00.000Z",
        )
        .await
        .unwrap();

        assert_eq!(result.transaction_type, "chapter-replace");
        assert!(result.review_required);
        assert_eq!(
            result.summary,
            "Replaced chapter 3 and marked it for review."
        );
        // touchedFiles：章节文件 + runtime 工件（user-brief 保留）+ index。
        assert_eq!(result.touched_files[0], "chapters/0003_Demo.md");
        assert_eq!(
            result.touched_files[1],
            "story/runtime/chapter-0003.plan.md"
        );
        assert!(*result.touched_files.last().unwrap() == "chapters/index.json");

        let book = root.join("books").join("b1");
        // 正文覆写 + 补尾换行。
        let content = tokio::fs::read_to_string(book.join("chapters").join("0003_Demo.md"))
            .await
            .unwrap();
        assert_eq!(content, "# 第3章 新稿\n\n人工修改后的正文。\n");
        // 旧稿归档（_manual_ 段 + 原 frontmatter/正文完整保留）。
        let versions_dir = book.join("chapters").join(".versions").join("0003");
        let mut names: Vec<String> = Vec::new();
        let mut entries = tokio::fs::read_dir(&versions_dir).await.unwrap();
        while let Some(entry) = entries.next_entry().await.unwrap() {
            names.push(entry.file_name().to_string_lossy().into_owned());
        }
        assert_eq!(names.len(), 1);
        assert!(names[0].starts_with("1782864000000_manual_"));
        let archived = tokio::fs::read_to_string(versions_dir.join(&names[0]))
            .await
            .unwrap();
        assert_eq!(archived, "# 第3章 旧稿\n\n旧正文。");
        // runtime：plan 删除、user-brief 保留、annotations 幸存（1800 审查轮）。
        assert!(!book
            .join("story")
            .join("runtime")
            .join("chapter-0003.plan.md")
            .exists());
        assert!(book
            .join("story")
            .join("runtime")
            .join("chapter-0003.user-brief.md")
            .exists());
        assert!(book
            .join("story")
            .join("runtime")
            .join("chapter-0003.annotations.json")
            .exists());
        // runtime：候选边车幸存（R103 批二/1802）。
        assert!(book
            .join("story")
            .join("runtime")
            .join("chapter-0003.annotation-candidates.json")
            .exists());
        // 索引：audit-failed + [warning] 注入 + updatedAt/wordCount 覆写。
        let index: Vec<ChapterMeta> = serde_json::from_str(
            &tokio::fs::read_to_string(book.join("chapters").join("index.json"))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(index[0].status, ChapterStatus::AuditFailed);
        assert_eq!(index[0].updated_at, "2026-07-01T00:00:00.000Z");
        assert_eq!(
            index[0].audit_issues,
            vec![format!("[warning] {MANUAL_REPLACEMENT_ISSUE}")]
        );
        assert_eq!(index[0].word_count, 9); // 标题行剥除，正文 9 个 CJK 码元
    }

    #[tokio::test]
    async fn empty_fulltext_and_missing_chapter_errors() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        fixture(&root).await;
        let err = execute_chapter_replace(
            &state(&root),
            "b1",
            3,
            "   ",
            ChapterVersionSource::Manual,
            0,
            "2026-07-01T00:00:00.000Z",
        )
        .await
        .unwrap_err();
        assert_eq!(err, "Chapter replacement requires fullText.");

        let err = execute_chapter_replace(
            &state(&root),
            "b1",
            5,
            "正文",
            ChapterVersionSource::Restore,
            0,
            "2026-07-01T00:00:00.000Z",
        )
        .await
        .unwrap_err();
        assert_eq!(err, "Chapter 5 not found.");
    }

    #[test]
    fn rough_length_strips_frontmatter_headings_and_whitespace() {
        let content = "---\ntitle: x\n---\n# 第1章 标题\n\n正文内容。\n## 小节\n尾部";
        assert_eq!(rough_chapter_length(content), 7); // 「正文内容。尾部」7 个码元
                                                      // 非 frontmatter 开头时首行 `---` 不剥离（TS ^--- 行首锚定）。
        assert_eq!(rough_chapter_length("正文"), 2);
    }

    #[tokio::test]
    async fn entity_rename_rewrites_content_and_renames_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let book = root.join("books").join("b1");
        tokio::fs::create_dir_all(book.join("chapters"))
            .await
            .unwrap();
        tokio::fs::create_dir_all(book.join("story").join("roles").join("主要角色"))
            .await
            .unwrap();
        tokio::fs::create_dir_all(book.join("story").join("snapshots").join("1"))
            .await
            .unwrap();
        tokio::fs::write(
            book.join("chapters").join("0001_风起.md"),
            "林动走出青阳镇。",
        )
        .await
        .unwrap();
        tokio::fs::write(book.join("story").join("current_state.md"), "主角：林动")
            .await
            .unwrap();
        tokio::fs::write(
            book.join("story")
                .join("roles")
                .join("主要角色")
                .join("林动.md"),
            "# 林动\n主角。",
        )
        .await
        .unwrap();
        // snapshots 与 .trash 不可改写。
        tokio::fs::write(
            book.join("story").join("snapshots").join("1").join("s.md"),
            "林动快照",
        )
        .await
        .unwrap();

        let result = execute_entity_rename(&state(&root), "b1", "林动", "林震")
            .await
            .unwrap();
        assert_eq!(result.transaction_type, "entity-rename");
        assert!(!result.review_required);
        assert_eq!(
            result.summary,
            "Renamed 林动 to 林震 across 3 files (1 file renamed on disk)."
        );
        // 内容替换 + 索引键无 chapterNumber。
        assert_eq!(
            tokio::fs::read_to_string(book.join("chapters").join("0001_风起.md"))
                .await
                .unwrap(),
            "林震走出青阳镇。"
        );
        assert_eq!(
            tokio::fs::read_to_string(book.join("story").join("snapshots").join("1").join("s.md"))
                .await
                .unwrap(),
            "林动快照"
        );
        // 文件重命名。
        assert!(book
            .join("story")
            .join("roles")
            .join("主要角色")
            .join("林震.md")
            .is_file());
        assert!(!book
            .join("story")
            .join("roles")
            .join("主要角色")
            .join("林动.md")
            .exists());
        let serialized = serde_json::to_value(&result).unwrap();
        assert!(serialized.get("chapterNumber").is_none());

        // 无命中 → 错误文案逐字。
        let err = execute_entity_rename(&state(&root), "b1", "不存在的人", "新人")
            .await
            .unwrap_err();
        assert_eq!(
            err,
            "No occurrences of \"不存在的人\" were found in \"b1\"."
        );
        // 路径分隔符拒绝。
        let err = execute_entity_rename(&state(&root), "b1", "林震", "../逃逸")
            .await
            .unwrap_err();
        assert_eq!(
            err,
            "Invalid rename target \"../逃逸\": entity names cannot contain path separators."
        );
    }

    #[tokio::test]
    async fn chapter_local_edit_three_level_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        fixture(&root).await;
        let book = root.join("books").join("b1");

        // ① 精确替换 + 归档 + 索引复核标记。
        let result = execute_chapter_local_edit(
            &state(&root),
            "b1",
            3,
            "旧正文。",
            "新正文。",
            1_782_864_000_000,
            "2026-07-01T00:00:00.000Z",
        )
        .await
        .unwrap();
        assert_eq!(result.transaction_type, "chapter-local-edit");
        assert_eq!(
            result.summary,
            "Patched chapter 3 and marked it for review."
        );
        assert_eq!(result.touched_files[0], "chapters/0003_Demo.md");
        let content = tokio::fs::read_to_string(book.join("chapters").join("0003_Demo.md"))
            .await
            .unwrap();
        assert_eq!(content, "# 第3章 旧稿\n\n新正文。");
        let index: Vec<ChapterMeta> = serde_json::from_str(
            &tokio::fs::read_to_string(book.join("chapters").join("index.json"))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            index[0].audit_issues,
            vec![format!("[warning] {MANUAL_TEXT_EDIT_ISSUE}")]
        );

        // ② 弹性空白：内容空白形态与目标不同（多个空格 vs 换行缩进）仍命中。
        tokio::fs::write(
            book.join("chapters").join("0003_Demo.md"),
            "# 第3章 旧稿\n\n新   正文。",
        )
        .await
        .unwrap();
        let result = execute_chapter_local_edit(
            &state(&root),
            "b1",
            3,
            "新\n  正文。",
            "弹性正文。",
            0,
            "2026-07-02T00:00:00.000Z",
        )
        .await
        .unwrap();
        assert!(result.summary.starts_with("Patched chapter 3"));
        let content = tokio::fs::read_to_string(book.join("chapters").join("0003_Demo.md"))
            .await
            .unwrap();
        assert_eq!(content, "# 第3章 旧稿\n\n弹性正文。");

        // ③ 近似段落：目标为段落的近似改写（≥24 码元 + dice 阈值）。
        tokio::fs::write(
            book.join("chapters").join("0003_Demo.md"),
            "# 第3章 旧稿\n\n他缓缓抬起头来望向远方的山峦，山风吹动他的衣角猎猎作响。\n\n第二段保持原样不动。",
        )
        .await
        .unwrap();
        let result = execute_chapter_local_edit(
            &state(&root),
            "b1",
            3,
            "他缓缓抬起头来望向远方的山峦，山风吹动他的衣角猎猎作响！",
            "近似替换后的段落。",
            0,
            "2026-07-03T00:00:00.000Z",
        )
        .await
        .unwrap();
        assert_eq!(result.transaction_type, "chapter-local-edit");
        let content = tokio::fs::read_to_string(book.join("chapters").join("0003_Demo.md"))
            .await
            .unwrap();
        assert_eq!(
            content,
            "# 第3章 旧稿\n\n近似替换后的段落。\n\n第二段保持原样不动。"
        );

        // 未命中 → 错误文案逐字；缺 targetText → 前置守卫。
        let err =
            execute_chapter_local_edit(&state(&root), "b1", 3, "根本不存在的文字", "x", 0, "t")
                .await
                .unwrap_err();
        assert_eq!(err, "Target text was not found in chapter 3.");
        let err = execute_chapter_local_edit(&state(&root), "b1", 3, "", "x", 0, "t")
            .await
            .unwrap_err();
        assert_eq!(
            err,
            "Chapter-local edits require targetText and replacementText."
        );
    }

    // ── R51/1653 号：日产出账本写点（编辑保存 Δ≠0 记账）──────────────

    #[tokio::test]
    async fn edit_transactions_record_word_count_deltas_in_writing_log() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        fixture(&root).await;
        let state = state(&root);
        let book = root.join("books").join("b1");

        // chapter-replace：wordCount 4 → 8（Δ=+4）记一行。
        execute_chapter_replace(
            &state,
            "b1",
            3,
            "# 第3章 新稿\n\n新正文更长一些。",
            ChapterVersionSource::Manual,
            1_782_864_000_000,
            "2026-07-01T00:00:00.000Z",
        )
        .await
        .unwrap();
        let rows = crate::utils::writing_log::load_writing_log(&book).await;
        assert_eq!(rows.len(), 1, "Δ≠0 记一行");
        assert_eq!(rows[0].chapter_num, 3);
        assert_eq!(rows[0].before, 4);
        assert_eq!(rows[0].after, 8);
        assert_eq!(rows[0].ts, "2026-07-01T00:00:00.000Z");

        // 同长度 replace（8 → 8，Δ=0）不记。
        execute_chapter_replace(
            &state,
            "b1",
            3,
            "# 第3章 新稿\n\n一二三四五六七八",
            ChapterVersionSource::Manual,
            1_782_864_000_001,
            "2026-07-01T00:00:01.000Z",
        )
        .await
        .unwrap();
        let rows = crate::utils::writing_log::load_writing_log(&book).await;
        assert_eq!(rows.len(), 1, "Δ=0 不记");

        // chapter-local-edit（8 → 4）追加第二行。
        execute_chapter_local_edit(
            &state,
            "b1",
            3,
            "一二三四五六七八",
            "新稿",
            1_782_864_000_002,
            "2026-07-01T00:00:02.000Z",
        )
        .await
        .unwrap();
        let rows = crate::utils::writing_log::load_writing_log(&book).await;
        assert_eq!(rows.len(), 2, "append 语义");
        assert_eq!(rows[1].before, 8);
        assert_eq!(rows[1].after, 2, "「新稿」= 2 码元");
    }
}
