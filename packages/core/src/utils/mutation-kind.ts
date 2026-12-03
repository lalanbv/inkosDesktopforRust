/**
 * R87/1760 号：聊天工具突变分类（TS 表 = Rust registry MutationKind 真源镜像，
 * 共享 golden mutation-kind-table.json 双端同读锁定——表内容与
 * engine-rs/src/interaction/registry.rs 的 tool_def! 三态逐键一致；registry
 * 变更经 Rust 常驻测试 mutation_kind_table_matches_golden 拦截，双腿同步更新）。
 *
 * R87 批一消费面：turnRollbackPlan 的「会写文件的聊天轮次」判定——
 * 非 ReadOnly 的工具执行进轮次触碰清单。三态语义（Rust MutationKind doc）：
 * - ReadOnly：无落盘、无项目外副作用；
 * - ProjectWrite：项目内落盘写入（素材入库、play 世界推进等）；
 * - ProductionMutation：生产变更面（章节/真相文件写入、子代理生产链）。
 */

export type MutationKind = "ReadOnly" | "ProjectWrite" | "ProductionMutation";

const TABLE: Readonly<Record<string, MutationKind>> = {
  "add_variable": "ProjectWrite",
  "author_skill": "ProjectWrite",
  "create_narrative_forecast": "ProjectWrite",
  "define_ending": "ProjectWrite",
  "delete_latest_chapter": "ProductionMutation",
  "fill_node": "ProjectWrite",
  "generate_cover": "ProductionMutation",
  "generate_node_image": "ProjectWrite",
  "get_narrative_forecast": "ProjectWrite",
  "grep": "ReadOnly",
  "import_chapters": "ProductionMutation",
  "ingest_material": "ProjectWrite",
  "ls": "ReadOnly",
  "manage_book_reference": "ProjectWrite",
  "patch_chapter_text": "ProductionMutation",
  "play_edit": "ProjectWrite",
  "play_revise": "ProjectWrite",
  "play_step": "ProjectWrite",
  "propose_action": "ProjectWrite",
  "read": "ReadOnly",
  "rename_entity": "ProductionMutation",
  "replace_chapter_text": "ProductionMutation",
  "research_web": "ProjectWrite",
  "resync_chapter_state": "ProductionMutation",
  "retrieve_material": "ReadOnly",
  "revise_node": "ProjectWrite",
  "revise_paragraph": "ProductionMutation",
  "select_narrative_branch": "ProjectWrite",
  "set_world_anchor": "ProjectWrite",
  "sub_agent": "ProductionMutation",
  "upsert_characters": "ProjectWrite",
  "use_skill": "ReadOnly",
  "write_truth_file": "ProductionMutation",
};

/** 工具名 → 突变分类；未注册工具（历史会话里的已退役名）返回 null（回退面按「未知突变」保守计）。 */
export function mutationKindOf(toolName: string): MutationKind | null {
  return TABLE[toolName] ?? null;
}

/** 表键集（测试与诊断面）。 */
export function mutationKindTableKeys(): string[] {
  return Object.keys(TABLE).sort();
}
