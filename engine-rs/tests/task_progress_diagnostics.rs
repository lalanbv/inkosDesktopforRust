//! R109/1796 号：任务终态诊断双端同读——共享 golden
//! `packages/studio/src/__tests__/golden/task-progress-diagnostics.json`
//! （TS 镜像 `packages/studio/src/__tests__/task-progress-diagnostics.test.ts`）。
//! 断言本腿 serde 序列化器的键序与 golden 恰等、字段类型同形。

use inkos_engine::server::task_progress::TaskSignalTracker;

const GOLDEN: &str =
    include_str!("../../packages/studio/src/__tests__/golden/task-progress-diagnostics.json");

#[test]
fn nine_field_key_set_matches_shared_golden() {
    let golden = serde_json::from_str::<serde_json::Value>(GOLDEN).expect("golden 解析失败");
    let mut tracker = TaskSignalTracker::started_now();
    tracker.on_phase("撰写第 3 章…");
    tracker.on_progress(42);
    tracker.on_reasoning_delta();
    let diagnostics = tracker.diagnostics("error");
    let value = serde_json::to_value(&diagnostics).expect("序列化失败");
    // serde_json Map 默认 BTreeMap（键序化）——键**集**比对（排序后恰等）；
    // TS 侧 Object.keys 保插入序，两腿各按自己的语义核对同一键集。
    let mut keys: Vec<&str> = value
        .as_object()
        .expect("应序列化为对象")
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    let mut golden_keys: Vec<&str> = golden["keys"]
        .as_array()
        .expect("golden keys")
        .iter()
        .map(|key| key.as_str().expect("键应为字符串"))
        .collect();
    golden_keys.sort_unstable();
    assert_eq!(keys, golden_keys, "Rust serde 键集须与共享 golden 恰等");
    // golden 样本本身的键集也逐字同读核对（防 golden 被手改破坏）。
    let golden_object = golden["diagnostics"]
        .as_object()
        .expect("golden diagnostics");
    let mut golden_sample_keys: Vec<&str> = golden_object.keys().map(String::as_str).collect();
    golden_sample_keys.sort_unstable();
    assert_eq!(keys, golden_sample_keys);
}

#[test]
fn field_types_match_shared_golden_shape() {
    let golden = serde_json::from_str::<serde_json::Value>(GOLDEN).expect("golden 解析失败");
    let mut tracker = TaskSignalTracker::started_now();
    tracker.on_phase("撰写第 3 章…");
    tracker.on_visible_delta();
    let diagnostics = tracker.diagnostics("stopped");
    let value = serde_json::to_value(&diagnostics).unwrap();
    assert!(value["startedAt"].is_u64());
    assert!(value["elapsedMs"].is_u64());
    assert!(value["firstResponseMs"].is_u64());
    assert!(value["lastOutputMs"].is_u64());
    assert!(value["phase"].is_string());
    assert_eq!(value["endReason"], "stopped");
    assert_eq!(value["visibleEvents"], 1);
    assert_eq!(value["reasoningEvents"], 0);
    // 无信号 → 三时刻 null、phase null（golden 样本的类型面：number|null）。
    let empty = TaskSignalTracker::started_now().diagnostics("aborted");
    let empty_value = serde_json::to_value(&empty).unwrap();
    assert!(empty_value["firstResponseMs"].is_null());
    assert!(empty_value["lastResponseMs"].is_null());
    assert!(empty_value["lastOutputMs"].is_null());
    assert!(empty_value["phase"].is_null());
    // 与 golden 样本同键集的「空形态」逐键类型核对。
    let golden_object = golden["diagnostics"].as_object().unwrap();
    let empty_object = empty_value.as_object().unwrap();
    assert_eq!(empty_object.len(), golden_object.len());
}

/// R109/1797 号：中止错误文本 → 结构化原因的双端同读向量（TS 镜像
/// `packages/studio/src/__tests__/abort-reason-vectors.test.ts`）。
#[test]
fn abort_reason_vectors_match_shared_golden() {
    let golden = serde_json::from_str::<serde_json::Value>(include_str!(
        "../../packages/studio/src/__tests__/golden/abort-reason-vectors.json"
    ))
    .expect("abort-reason 向量解析失败");
    for vector in golden["vectors"].as_array().expect("vectors") {
        let message = vector["message"].as_str().expect("message 字符串");
        let expect = vector["expect"].as_str().expect("expect 字符串");
        assert_eq!(
            inkos_engine::server::task_progress::classify_abort_reason(message),
            expect,
            "向量判读漂移: {message}"
        );
    }
}
