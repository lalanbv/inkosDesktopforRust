//! R87 批三/1765 号：轮回退的文件字节面还原执行计划（纯函数、确定性；
//! TS 镜像 = packages/core/src/utils/turn-rollback-restore.ts，共享 golden
//! turn-rollback-restore-vectors.json 双端同读锁定）。
//!
//! 批一 turn_rollback_plan 回答「撤销哪些消息、触碰面是什么」；本函数回答
//! 「每个被撤销的章编辑取哪条版本写回」。版本链真源 = 章版本链
//! `books/<id>/chapters/.versions/<NNNN>/<13位毫秒>_<source>_<uuid>.md`
//! （chapter_workspace 的 archive_chapter_version——replace/patch 每次编辑
//! 恰存一档「改前内容」，链 append-only、与 R61 结构撤销共享同一底座）。
//!
//! 「本轮之前」判定 = 链长计数（零墙钟依赖）：被撤销轮范围内对该章的
//! 白名单编辑（replace_chapter_text / patch_chapter_text）共 N 次 → 每次
//! 编辑恰插一档「改前内容」→ 链顶 N 档全是本轮产物 → 还原目标 = 链
//! （createdAt 降序）中第 N 条（1 基，即 0 基 `chain[N-1]`）。链长 ≥ N
//! 即可还原（恰等 = 本轮之前的版本恰是链尾最后一档，合法）。
//!
//! 非章文件降级策略（不猜、不静默）：链空（本轮新增章）→ skip
//! `no-versions`；链不足 → skip `version-pruned`；白名单外突变工具由端点
//! 层显式 400/降级备案，不喂入本函数。
//!
//! 与 R61 结构撤销互不干扰：本计划只读链；消费方（端点执行层）不得调用
//! archive_chapter_version（不插新档——链长不变是 R61 判定面前提），也不
//! 触碰 structure-ops 日志 / chapters/.trash / story/snapshots。

use serde_json::Value;

/// 还原动作（TS `TurnRollbackRestoreAction` 镜像；camelCase 序列化对齐）。
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnRollbackRestoreAction {
    pub book_id: String,
    pub chapter_number: u32,
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// 还原执行计划（TS `TurnRollbackRestorePlan` 镜像）。
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnRollbackRestorePlan {
    pub actions: Vec<TurnRollbackRestoreAction>,
    pub restore_count: u64,
    pub skip_count: u64,
}

/// 参数错误（双端同文；端点层 400）。
#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct TurnRollbackRestoreParamsError(pub String);

/// 版本链键（`{bookId}:{4位补零章号}`——双端一致聚合键）。
pub fn chapter_version_chain_key(book_id: &str, chapter_number: u32) -> String {
    format!("{book_id}:{chapter_number:04}")
}

/// 还原执行计划。输入=端点层聚合好的每章编辑计数 + 各章版本链（降序投影）。
/// 同章重复输入 = 聚合遗漏，显式拒绝；editCount 非 ≥1 整数 = 参数错误。
pub fn turn_rollback_restore_plan(
    edited_chapters: &[Value],
    chains: &Value,
) -> Result<TurnRollbackRestorePlan, TurnRollbackRestoreParamsError> {
    let mut seen: Vec<String> = Vec::new();
    let mut parsed: Vec<(String, u32, usize)> = Vec::new();
    for chapter in edited_chapters {
        let book_id = chapter
            .get("bookId")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                TurnRollbackRestoreParamsError("bookId must be a non-empty string".into())
            })?
            .to_string();
        let chapter_number = chapter
            .get("chapterNumber")
            .and_then(Value::as_u64)
            .filter(|value| (1..=u32::MAX as u64).contains(value))
            .ok_or_else(|| {
                TurnRollbackRestoreParamsError(format!(
                    "Invalid chapterNumber: {} (must be an integer >= 1)",
                    chapter
                        .get("chapterNumber")
                        .map(|v| v.to_string())
                        .unwrap_or_else(|| "undefined".into()),
                ))
            })? as u32;
        let edit_count = chapter
            .get("editCount")
            .and_then(Value::as_u64)
            .filter(|value| *value >= 1)
            .ok_or_else(|| {
                TurnRollbackRestoreParamsError(format!(
                    "Invalid editCount for chapter {chapter_number}: {} (must be an integer >= 1)",
                    chapter
                        .get("editCount")
                        .map(|v| v.to_string())
                        .unwrap_or_else(|| "undefined".into()),
                ))
            })? as usize;
        let key = chapter_version_chain_key(&book_id, chapter_number);
        if seen.contains(&key) {
            return Err(TurnRollbackRestoreParamsError(format!(
                "Duplicate edited chapter: {key}"
            )));
        }
        seen.push(key);
        parsed.push((book_id, chapter_number, edit_count));
    }
    let empty = Vec::new();
    let mut actions = Vec::new();
    let mut restore_count: u64 = 0;
    let mut skip_count: u64 = 0;
    for (book_id, chapter_number, edit_count) in parsed {
        let key = chapter_version_chain_key(&book_id, chapter_number);
        let chain = chains.get(&key).and_then(Value::as_array).unwrap_or(&empty);
        if chain.is_empty() {
            actions.push(TurnRollbackRestoreAction {
                book_id,
                chapter_number,
                action: "skip".into(),
                version_id: None,
                reason: Some("no-versions".into()),
            });
            skip_count += 1;
            continue;
        }
        if chain.len() < edit_count {
            actions.push(TurnRollbackRestoreAction {
                book_id,
                chapter_number,
                action: "skip".into(),
                version_id: None,
                reason: Some("version-pruned".into()),
            });
            skip_count += 1;
            continue;
        }
        let version_id = chain[edit_count - 1]
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        actions.push(TurnRollbackRestoreAction {
            book_id,
            chapter_number,
            action: "restore".into(),
            version_id: Some(version_id),
            reason: None,
        });
        restore_count += 1;
    }
    Ok(TurnRollbackRestorePlan {
        actions,
        restore_count,
        skip_count,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const GOLDEN: &str = include_str!(
        "../../../packages/core/src/__tests__/golden/turn-rollback-restore-vectors.json"
    );

    /// 共享 golden 双端同读：逐向量与 TS turnRollbackRestorePlan 同判。
    #[test]
    fn golden_locks_turn_rollback_restore() {
        let golden: Value = serde_json::from_str(GOLDEN).expect("golden 是合法 JSON");
        let cases = golden
            .get("cases")
            .and_then(Value::as_array)
            .expect("cases 数组");
        assert!(!cases.is_empty());
        for vector in cases {
            let name = vector.get("name").and_then(Value::as_str).unwrap_or("?");
            let edited_chapters: Vec<Value> = vector
                .get("editedChapters")
                .and_then(Value::as_array)
                .expect("editedChapters 数组")
                .clone();
            let chains = vector.get("chains").cloned().unwrap_or(Value::Null);
            let expected_error = vector.get("expectedError");
            let result = turn_rollback_restore_plan(&edited_chapters, &chains);
            if let Some(expected) = expected_error {
                let message = expected.as_str().expect("expectedError 字符串");
                let err = result.expect_err(name);
                assert_eq!(err.0, message, "{name} 错误文案漂移");
                continue;
            }
            let plan = result.unwrap_or_else(|err| panic!("{name}: 应有计划，得到 {err}"));
            let actual = serde_json::to_value(&plan).unwrap();
            let expected = vector.get("expected").expect("expected");
            assert_eq!(actual, *expected, "{name} 与 golden 漂移");
        }
    }
}
