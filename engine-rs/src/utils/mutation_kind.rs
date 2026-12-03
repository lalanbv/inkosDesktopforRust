//! R87/1760 号：聊天工具突变分类（TS 镜像 = packages/core/src/utils/
//! mutation-kind.ts，共享 golden mutation-kind-table.json 双端同读锁定——
//! 表内容与 interaction/registry.rs 的 tool_def! 三态逐键一致；registry
//! 变更经常驻测试 mutation_kind_table_matches_golden 拦截，双腿同步更新）。

/// 突变分类（TS `MutationKind` 镜像；三态语义见 registry.rs MutationKind doc）。
pub type MutationKind = &'static str;

pub const READ_ONLY: MutationKind = "ReadOnly";
pub const PROJECT_WRITE: MutationKind = "ProjectWrite";
pub const PRODUCTION_MUTATION: MutationKind = "ProductionMutation";

/// 工具名 → 突变分类；表外名（历史会话里的已退役工具）返回 None（回退面按
/// 「未知突变」保守计）。TS `mutationKindOf` 镜像。
pub fn mutation_kind_of(tool_name: &str) -> Option<MutationKind> {
    match tool_name {
        "add_variable" => Some(PROJECT_WRITE),
        "author_skill" => Some(PROJECT_WRITE),
        "create_narrative_forecast" => Some(PROJECT_WRITE),
        "define_ending" => Some(PROJECT_WRITE),
        "delete_latest_chapter" => Some(PRODUCTION_MUTATION),
        "fill_node" => Some(PROJECT_WRITE),
        "generate_cover" => Some(PRODUCTION_MUTATION),
        "generate_node_image" => Some(PROJECT_WRITE),
        "get_narrative_forecast" => Some(PROJECT_WRITE),
        "grep" => Some(READ_ONLY),
        "import_chapters" => Some(PRODUCTION_MUTATION),
        "ingest_material" => Some(PROJECT_WRITE),
        "ls" => Some(READ_ONLY),
        "manage_book_reference" => Some(PROJECT_WRITE),
        "patch_chapter_text" => Some(PRODUCTION_MUTATION),
        "play_edit" => Some(PROJECT_WRITE),
        "play_revise" => Some(PROJECT_WRITE),
        "play_step" => Some(PROJECT_WRITE),
        "propose_action" => Some(PROJECT_WRITE),
        "read" => Some(READ_ONLY),
        "rename_entity" => Some(PRODUCTION_MUTATION),
        "replace_chapter_text" => Some(PRODUCTION_MUTATION),
        "research_web" => Some(PROJECT_WRITE),
        "resync_chapter_state" => Some(PRODUCTION_MUTATION),
        "retrieve_material" => Some(READ_ONLY),
        "revise_node" => Some(PROJECT_WRITE),
        "revise_paragraph" => Some(PRODUCTION_MUTATION),
        "select_narrative_branch" => Some(PROJECT_WRITE),
        "set_world_anchor" => Some(PROJECT_WRITE),
        "sub_agent" => Some(PRODUCTION_MUTATION),
        "upsert_characters" => Some(PROJECT_WRITE),
        "use_skill" => Some(READ_ONLY),
        "write_truth_file" => Some(PRODUCTION_MUTATION),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GOLDEN: &str =
        include_str!("../../../packages/core/src/__tests__/golden/mutation-kind-table.json");

    /// 共享 golden 双端同读：表逐键一致（键集与值双向）。
    #[test]
    fn table_matches_golden() {
        let golden: Vec<(String, String)> =
            serde_json::from_str(GOLDEN).expect("golden 是合法 JSON");
        for (name, kind) in &golden {
            assert_eq!(
                mutation_kind_of(name),
                Some(kind.as_str()),
                "{name} 与 golden 漂移"
            );
        }
        // 反向：表无 golden 外的键（golden 键集 = 表键集）。
        for name in [
            "add_variable",
            "author_skill",
            "create_narrative_forecast",
            "define_ending",
            "delete_latest_chapter",
            "fill_node",
            "generate_cover",
            "generate_node_image",
            "get_narrative_forecast",
            "grep",
            "import_chapters",
            "ingest_material",
            "ls",
            "manage_book_reference",
            "patch_chapter_text",
            "play_edit",
            "play_revise",
            "play_step",
            "propose_action",
            "read",
            "rename_entity",
            "replace_chapter_text",
            "research_web",
            "resync_chapter_state",
            "retrieve_material",
            "revise_node",
            "revise_paragraph",
            "select_narrative_branch",
            "set_world_anchor",
            "sub_agent",
            "upsert_characters",
            "use_skill",
            "write_truth_file",
        ] {
            assert!(mutation_kind_of(name).is_some(), "{name} 应在表内");
        }
        assert!(mutation_kind_of("retired_tool_from_history").is_none());
    }
}
