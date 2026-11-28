//! R68：schema-parity golden 差分（默认 feature 免 schemars 依赖）。
//!
//! 唯一事实源 = `packages/core/src/__tests__/golden/schema-parity/<Name>.json`
//! （由 `engine-rs/src/schema_export.rs` 在 feature `schema-export` 下生成；
//! 新鲜度门 = `cargo test --features schema-export --lib schema_export`，
//! 集成在 `pnpm verify:engine-bindings`）。本测试在**默认构建**下守：
//! 1. 生成面三列 == 1704 手工表 rust 列（迁移一致，逐格）；
//! 2. 信封自洽（probe 面 ⊆ schema properties 分区完备；always==minimal 面、
//!    conditional==maximal−minimal）；
//! 3. unknownKeys 列 ∈ {deny, ignore}（TS 侧对齐由 schema-parity.test.ts 咬）。
//!
//! TS 面断言（zod→JSON Schema + 交叉规则 R1–R6）=
//! `packages/core/src/__tests__/schema-parity.test.ts`（64 测）。

use serde_json::Value;

const GOLDEN_DIR: &str = "packages/core/src/__tests__/golden/schema-parity";
const HAND_TABLE: &str = "packages/core/src/__tests__/golden/runtime-state-key-parity.json";

/// 配对名清单（与 schema_export.rs registry 一致；新增配对两处同步）。
const PAIRS: [&str; 11] = [
    "manifest",
    "hookRecord",
    "hooksState",
    "chapterSummaryRow",
    "chapterSummariesState",
    "currentStateFact",
    "currentStateState",
    // R68 批二（1710）：四对——无手工表，只做信封自检（手工表对比见
    // HAND_TABLE_PAIRS）。
    "bookRules",
    "bookConfig",
    "projectConfig",
    "llmConfig",
];

/// 有 1704 手工表的配对（迁移一致对比限此集合）。
const HAND_TABLE_PAIRS: [&str; 7] = [
    "manifest",
    "hookRecord",
    "hooksState",
    "chapterSummaryRow",
    "chapterSummariesState",
    "currentStateFact",
    "currentStateState",
];

fn repo_root() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..")
}

fn load(name: &str) -> Value {
    let path = repo_root().join(GOLDEN_DIR).join(format!("{name}.json"));
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| {
        panic!(
            "缺 golden：{}（{e}）——重导出见 schema_export.rs",
            path.display()
        )
    });
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("{} 非法 JSON：{e}", path.display()))
}

fn str_list(value: &Value, key: &str) -> Vec<String> {
    value[key]
        .as_array()
        .unwrap_or_else(|| panic!("{key} 应为数组"))
        .iter()
        .map(|v| v.as_str().expect("键名应为字符串").to_string())
        .collect()
}

#[test]
fn schema_parity_columns_match_hand_table_rust_column() {
    let hand: Value = serde_json::from_str(
        &std::fs::read_to_string(repo_root().join(HAND_TABLE)).expect("1704 手工表应在位"),
    )
    .expect("手工表非法 JSON");
    // 批二四对（bookRules/bookConfig/projectConfig/llmConfig）无手工表——
    // 它们的矩阵=交叉规则（TS 侧 schema-parity.test.ts）+本文件信封自检，
    // 迁移一致对比限 1704 手工表七对。
    for name in HAND_TABLE_PAIRS {
        let envelope = load(name);
        let hand_entry = &hand["files"][name];
        assert!(
            hand_entry.is_object(),
            "手工表缺 {name}——配对表两处（schema_export.rs registry + PAIRS）须同步"
        );
        for column in ["always", "conditional", "never"] {
            let mechanical = {
                let mut v = str_list(&envelope["columns"], column);
                v.sort();
                v
            };
            let hand_list = {
                let mut v = str_list(&hand_entry["rust"], column);
                v.sort();
                v
            };
            assert_eq!(
                mechanical, hand_list,
                "{name}.{column}：机械矩阵与 1704 手工表漂移——serde 面改了须重导出并复查手工表语义"
            );
        }
    }
}

#[test]
fn schema_parity_envelopes_self_consistent() {
    for name in PAIRS {
        let envelope = load(name);
        let props: Vec<String> = {
            let mut v: Vec<String> = envelope["jsonSchema"]["properties"]
                .as_object()
                .unwrap_or_else(|| panic!("{name}: jsonSchema.properties 应为对象"))
                .keys()
                .cloned()
                .collect();
            v.sort();
            v
        };
        let always = str_list(&envelope["columns"], "always");
        let conditional = str_list(&envelope["columns"], "conditional");
        let never = str_list(&envelope["columns"], "never");
        let minimal = str_list(&envelope, "probeMinimalKeys");
        let maximal = str_list(&envelope, "probeMaximalKeys");
        // 分区完备：每个 property 恰在（always∪conditional）与 never 之一。
        for key in &props {
            let in_surface = always.contains(key) || conditional.contains(key);
            let in_never = never.contains(key);
            assert!(
                in_surface ^ in_never,
                "{name}: 键 {key} 必须恰在（always∪conditional）与 never 之一"
            );
        }
        // probe 面自洽：always==minimal、conditional==maximal−minimal。
        assert_eq!(minimal, always, "{name}: probeMinimalKeys 应恰为 always 列");
        let maximal_minus_minimal: Vec<String> = maximal
            .iter()
            .filter(|k| !minimal.contains(k))
            .cloned()
            .collect();
        assert_eq!(
            maximal_minus_minimal, conditional,
            "{name}: conditional 应恰为 maximal−minimal 面"
        );
        // unknownKeys 列 ∈ {deny, ignore}。
        let policy = envelope["unknownKeys"]
            .as_str()
            .expect("unknownKeys 应为串");
        assert!(
            policy == "deny" || policy == "ignore",
            "{name}: unknownKeys 非法值 {policy}"
        );
    }
}
