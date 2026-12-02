//! R53/1657 号：章版本比较 LCS 行级 diff 纯函数（TS 镜像 =
//! packages/core/src/utils/text-diff.ts，golden text-diff-vectors.json
//! 锁定）。算法与 studio series-backfill `diffLines` 同构（186 号形态）；
//! 章历史比较面为纯前端功能（S 为主），Rust 侧 golden 纪律镜像。

/// 行分类（TS `TextDiffLine` 镜像）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TextDiffKind {
    Kept,
    Removed,
    Added,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct TextDiffLine {
    pub kind: TextDiffKind,
    pub text: String,
}

/// LCS DP 单元格上限（16_000_000 × 4B = 64 MiB）：超长文档退化为整段单块替换，
/// 防 O(n·m) OOM；仍严格满足全 accept ≡ new_text、全 reject ≡ old_text 不变量
/// （与 TS `DIFF_DP_CELL_LIMIT` 同值同构）。
const DIFF_DP_CELL_LIMIT: usize = 16_000_000;

fn diff_sequences(old_units: &[&str], new_units: &[&str]) -> Vec<TextDiffLine> {
    let n = old_units.len();
    let m = new_units.len();
    // 公共前缀直通：回溯首判条件即为 `old_units[i] == new_units[j]`，剥离公共前缀
    // 与全量 DP 逐项同序等价；完全相同文本走 0 DP 分配快路径。
    let mut prefix = 0usize;
    while prefix < n && prefix < m && old_units[prefix] == new_units[prefix] {
        prefix += 1;
    }
    let mut out = Vec::with_capacity(n.max(m));
    for &unit in &old_units[..prefix] {
        out.push(TextDiffLine {
            kind: TextDiffKind::Kept,
            text: unit.to_string(),
        });
    }
    let rem_n = n - prefix;
    let rem_m = m - prefix;
    if rem_n == 0 {
        for &unit in &new_units[prefix..] {
            out.push(TextDiffLine {
                kind: TextDiffKind::Added,
                text: unit.to_string(),
            });
        }
        return out;
    }
    if rem_m == 0 {
        for &unit in &old_units[prefix..] {
            out.push(TextDiffLine {
                kind: TextDiffKind::Removed,
                text: unit.to_string(),
            });
        }
        return out;
    }
    let cols = rem_m + 1;
    let cell_count = (rem_n + 1).saturating_mul(cols);
    if cell_count > DIFF_DP_CELL_LIMIT {
        for &unit in &old_units[prefix..] {
            out.push(TextDiffLine {
                kind: TextDiffKind::Removed,
                text: unit.to_string(),
            });
        }
        for &unit in &new_units[prefix..] {
            out.push(TextDiffLine {
                kind: TextDiffKind::Added,
                text: unit.to_string(),
            });
        }
        return out;
    }
    // 单块扁平 Vec<u32>（1 次连续内存分配替代 rem_n+1 次堆分配，优化缓存局部性）。
    let mut dp = vec![0u32; cell_count];
    for i in (0..rem_n).rev() {
        let old_val = old_units[prefix + i];
        let row_off = i * cols;
        let next_row_off = row_off + cols;
        for j in (0..rem_m).rev() {
            dp[row_off + j] = if old_val == new_units[prefix + j] {
                dp[next_row_off + j + 1] + 1
            } else {
                dp[next_row_off + j].max(dp[row_off + j + 1])
            };
        }
    }
    let (mut i, mut j) = (0usize, 0usize);
    while i < rem_n && j < rem_m {
        if old_units[prefix + i] == new_units[prefix + j] {
            out.push(TextDiffLine {
                kind: TextDiffKind::Kept,
                text: old_units[prefix + i].to_string(),
            });
            i += 1;
            j += 1;
        } else if dp[(i + 1) * cols + j] >= dp[i * cols + j + 1] {
            out.push(TextDiffLine {
                kind: TextDiffKind::Removed,
                text: old_units[prefix + i].to_string(),
            });
            i += 1;
        } else {
            out.push(TextDiffLine {
                kind: TextDiffKind::Added,
                text: new_units[prefix + j].to_string(),
            });
            j += 1;
        }
    }
    while i < rem_n {
        out.push(TextDiffLine {
            kind: TextDiffKind::Removed,
            text: old_units[prefix + i].to_string(),
        });
        i += 1;
    }
    while j < rem_m {
        out.push(TextDiffLine {
            kind: TextDiffKind::Added,
            text: new_units[prefix + j].to_string(),
        });
        j += 1;
    }
    out
}

/// LCS 行级 diff：旧独有=removed、新独有=added、共有=kept。行切分 = `\n`
/// （章正文正典 LF，CR 视作行内容一部分）。TS 镜像 = `diffChapterText`。
pub fn diff_chapter_text(old_text: &str, new_text: &str) -> Vec<TextDiffLine> {
    let old_lines: Vec<&str> = old_text.split('\n').collect();
    let new_lines: Vec<&str> = new_text.split('\n').collect();
    diff_sequences(&old_lines, &new_lines)
}

/// R83（1751 号）：逐块采纳块类型（TS `DiffBlock` 逐键镜像）。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum DiffBlock {
    Equal {
        units: Vec<String>,
    },
    Change {
        id: usize,
        removed: Vec<String>,
        added: Vec<String>,
    },
}

/// 变更块决策（TS `HunkDecision` 镜像）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HunkDecision {
    Accept,
    Reject,
}

fn group_diff_to_blocks(lines: &[TextDiffLine]) -> Vec<DiffBlock> {
    let mut blocks = Vec::new();
    let mut next_id = 0usize;
    let mut i = 0usize;
    while i < lines.len() {
        if lines[i].kind == TextDiffKind::Kept {
            let mut units = Vec::new();
            while i < lines.len() && lines[i].kind == TextDiffKind::Kept {
                units.push(lines[i].text.clone());
                i += 1;
            }
            blocks.push(DiffBlock::Equal { units });
        } else {
            let mut removed = Vec::new();
            let mut added = Vec::new();
            while i < lines.len() && lines[i].kind != TextDiffKind::Kept {
                match lines[i].kind {
                    TextDiffKind::Removed => removed.push(lines[i].text.clone()),
                    TextDiffKind::Added => added.push(lines[i].text.clone()),
                    TextDiffKind::Kept => break,
                }
                i += 1;
            }
            blocks.push(DiffBlock::Change {
                id: next_id,
                removed,
                added,
            });
            next_id += 1;
        }
    }
    blocks
}

/// R83（1751 号）：行级 diff 聚合成可逐块采纳/拒绝的变更块序列（与 TS `buildDiffHunks` 同构）。
pub fn build_diff_hunks(old_text: &str, new_text: &str) -> Vec<DiffBlock> {
    let lines = diff_chapter_text(old_text, new_text);
    group_diff_to_blocks(&lines)
}

fn is_sentence_terminator(ch: char) -> bool {
    matches!(ch, '。' | '！' | '？' | '；' | '!' | '?' | '\n')
}

fn is_closing_punct(ch: char) -> bool {
    matches!(ch, '”' | '’' | '」' | '』' | '）' | '》' | '"' | ')')
}

/// R83（1751 号）：中文句读无损切分（借切片零分配；与 TS `splitChineseSentences` 逐字符同构）。
pub fn split_chinese_sentences(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut start = 0usize;
    let mut iter = text.char_indices().peekable();
    while let Some((idx, ch)) = iter.next() {
        if is_sentence_terminator(ch) {
            let mut end = idx + ch.len_utf8();
            if ch != '\n' {
                while let Some(&(next_idx, next_ch)) = iter.peek() {
                    if is_closing_punct(next_ch) {
                        end = next_idx + next_ch.len_utf8();
                        iter.next();
                    } else {
                        break;
                    }
                }
            }
            out.push(&text[start..end]);
            start = end;
        }
    }
    if start < text.len() {
        out.push(&text[start..]);
    }
    out
}

/// R83（1751 号）：按中文句读切分并聚合成句级逐块采纳序列（与 TS `buildSentenceDiffHunks` 同构）。
pub fn build_sentence_diff_hunks(old_text: &str, new_text: &str) -> Vec<DiffBlock> {
    let old_units = split_chinese_sentences(old_text);
    let new_units = split_chinese_sentences(new_text);
    let lines = diff_sequences(&old_units, &new_units);
    group_diff_to_blocks(&lines)
}

/// 按逐块决策合并成最终文本（`line_mode=true` 用 `\n` 连接，否则无缝拼接）。
pub fn apply_diff_hunk_decisions(
    blocks: &[DiffBlock],
    decisions: &std::collections::HashMap<usize, HunkDecision>,
    line_mode: bool,
) -> String {
    let mut units: Vec<&str> = Vec::new();
    for block in blocks {
        match block {
            DiffBlock::Equal { units: eq } => {
                for u in eq {
                    units.push(u.as_str());
                }
            }
            DiffBlock::Change { id, removed, added } => {
                let decision = decisions.get(id).copied().unwrap_or(HunkDecision::Accept);
                let chosen = match decision {
                    HunkDecision::Accept => added,
                    HunkDecision::Reject => removed,
                };
                for u in chosen {
                    units.push(u.as_str());
                }
            }
        }
    }
    if line_mode {
        units.join("\n")
    } else {
        units.concat()
    }
}

/// R83（1751 号）：检测某变更块是否增删了设定专名/冻结词（按输入序去重，与 TS 同构）。
pub fn detect_touched_frozen_terms(
    removed_text: &str,
    added_text: &str,
    frozen_terms: &[&str],
) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut touched = Vec::new();
    for &raw in frozen_terms {
        let term = raw.trim();
        if term.is_empty() || !seen.insert(term) {
            continue;
        }
        if removed_text.matches(term).count() != added_text.matches(term).count() {
            touched.push(term.to_string());
        }
    }
    touched
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn modify_block_and_tail_add() {
        let diff = diff_chapter_text("# 第1章\n\n旧正文。\n", "# 第1章\n\n新正文更长。\n\n尾段。");
        let summary: Vec<&str> = diff
            .iter()
            .map(|line| match line.kind {
                TextDiffKind::Kept => "k",
                TextDiffKind::Removed => "-",
                TextDiffKind::Added => "+",
            })
            .collect();
        // 保留头两行 + 改一行（-旧+新）+ 旧尾空行 kept 对齐 + 尾段 added。
        assert_eq!(summary, vec!["k", "k", "-", "+", "k", "+"]);
    }

    #[test]
    fn identical_text_fast_path_and_emoji_sentences() {
        let same = (1..=500)
            .map(|i| format!("第{i}行正文"))
            .collect::<Vec<_>>()
            .join("\n");
        let blocks = build_diff_hunks(&same, &same);
        assert_eq!(blocks.len(), 1);
        assert!(matches!(blocks[0], DiffBlock::Equal { .. }));

        let emoji = "她说“出发😀。”火箭升空🚀！";
        let parts = split_chinese_sentences(emoji);
        assert_eq!(parts, vec!["她说“出发😀。”", "火箭升空🚀！"]);
        assert_eq!(parts.concat(), emoji);
    }
}
