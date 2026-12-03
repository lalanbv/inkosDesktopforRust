//! R87/1760 号：聊天轮次检查点——「回到本轮之前」回退计划纯函数（TS 镜像 =
//! packages/core/src/utils/turn-rollback.ts，共享 golden
//! turn-rollback-vectors.json 双端同读锁定）。批一数据面：轮边界切分 + 被
//! 撤销轮写类工具触碰面推导（mutation 分类经 mutation_kind_of=registry
//! MutationKind 镜像；触碰文件推导口径见 TS 侧头注，逐值同构）。

use serde_json::Value;

use crate::utils::mutation_kind::mutation_kind_of;

/// 回退计划（TS `TurnRollbackPlan` 镜像；camelCase 序列化对齐）。
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnRollbackPlan {
    pub keep_message_count: u64,
    pub rolled_back_message_count: u64,
    pub touched_files: Vec<String>,
    pub has_unknown_mutation: bool,
    pub has_mutating_tools: bool,
}

/// 轮起点判定（TS isTurnStart 同构）。
fn is_turn_start(message: &Value) -> bool {
    message.get("role").and_then(Value::as_str) == Some("user")
}

/// 单工具触碰面推导（已知键直取，其余不计——TS 同构）。
fn touched_files_of_tool(args: &Value, out: &mut Vec<String>) {
    let Some(record) = args.as_object() else {
        return;
    };
    for key in ["path", "file"] {
        if let Some(value) = record.get(key).and_then(Value::as_str) {
            if !value.is_empty() && !out.contains(&value.to_string()) {
                out.push(value.to_string());
            }
        }
    }
    if let Some(book_id) = record.get("bookId").and_then(Value::as_str) {
        if !book_id.is_empty() {
            let marker = format!("books/{book_id}/");
            if !out.contains(&marker) {
                out.push(marker);
            }
        }
    }
}

/// 回退计划：`turn_index`（0 基）=回退到该轮之前；越界/负返回 None（端点面
/// 404 而非静默空计划——TS null 同构）。
pub fn turn_rollback_plan(messages: &[Value], turn_index: i64) -> Option<TurnRollbackPlan> {
    if turn_index < 0 {
        return None;
    }
    let mut user_starts = Vec::new();
    for (index, message) in messages.iter().enumerate() {
        if is_turn_start(message) {
            user_starts.push(index);
        }
    }
    let turn_index = usize::try_from(turn_index).ok()?;
    if turn_index >= user_starts.len() {
        return None;
    }
    let cut_at = user_starts[turn_index];
    let mut touched: Vec<String> = Vec::new();
    let mut has_unknown_mutation = false;
    let mut has_mutating_tools = false;
    for message in &messages[cut_at..] {
        for execution in message
            .get("toolExecutions")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let Some(tool) = execution.get("tool").and_then(Value::as_str) else {
                continue;
            };
            let Some(kind) = mutation_kind_of(tool) else {
                has_unknown_mutation = true;
                continue;
            };
            if kind == "ReadOnly" {
                continue;
            }
            has_mutating_tools = true;
            touched_files_of_tool(execution.get("args").unwrap_or(&Value::Null), &mut touched);
        }
    }
    Some(TurnRollbackPlan {
        keep_message_count: cut_at as u64,
        rolled_back_message_count: (messages.len() - cut_at) as u64,
        touched_files: touched,
        has_unknown_mutation,
        has_mutating_tools,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const GOLDEN: &str =
        include_str!("../../../packages/core/src/__tests__/golden/turn-rollback-vectors.json");

    /// 共享 golden 双端同读：逐向量与 TS turnRollbackPlan 同判。
    #[test]
    fn golden_locks_turn_rollback() {
        let golden: Value = serde_json::from_str(GOLDEN).expect("golden 是合法 JSON");
        let messages = golden
            .get("messages")
            .and_then(Value::as_array)
            .expect("messages 数组");
        let cases = golden
            .get("cases")
            .and_then(Value::as_array)
            .expect("cases 数组");
        assert!(!cases.is_empty());
        for vector in cases {
            let name = vector.get("name").and_then(Value::as_str).unwrap_or("?");
            let turn_index = vector
                .get("turnIndex")
                .and_then(Value::as_i64)
                .expect("turnIndex");
            let expected = vector.get("expected").expect("expected");
            let plan = turn_rollback_plan(messages, turn_index);
            if expected.is_null() {
                assert!(plan.is_none(), "{name}: 应越界 null");
                continue;
            }
            let plan = plan.unwrap_or_else(|| panic!("{name}: 应有计划"));
            let actual = serde_json::to_value(&plan).unwrap();
            assert_eq!(actual, *expected, "{name} 与 golden 漂移");
        }
    }
}
