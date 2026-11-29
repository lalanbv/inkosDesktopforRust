//! Phase 2 → Phase 3 自动迁移
//!
//! 检测 projects.json（旧格式），迁移为默认工作区。

use super::WorkspaceList;
use anyhow::Context;
use serde::Deserialize;
use std::path::Path;

/// Phase 2 projects.json schema
#[derive(Debug, Deserialize)]
struct Phase2ProjectList {
    projects: Vec<Phase2Project>,
    #[serde(default)]
    #[allow(dead_code)]
    last_selected: usize,
}

#[derive(Debug, Deserialize)]
struct Phase2Project {
    path: String,
}

/// 迁移 Phase 2 数据到 Phase 3（自动触发，幂等）
///
/// 返回：true = 执行了迁移，false = 不需要迁移
pub fn migrate_from_phase2(app_data_dir: &Path) -> anyhow::Result<bool> {
    let ws_path = app_data_dir.join("workspaces.json");
    let old_path = app_data_dir.join("projects.json");

    // 已迁移（workspaces.json 存在）→ 跳过
    if ws_path.exists() {
        return Ok(false);
    }

    // 无旧数据 → 跳过
    if !old_path.exists() {
        return Ok(false);
    }

    // 1719 号守卫：非 Phase 2 形态 → 按「无旧数据」跳过。projects.json 这
    // 个文件名先后承载过两种 schema——Phase 2 的 {projects:[...]} 与现役
    // RecentProjects 的 {recent,last_opened}（projects.rs）；现役格式/损坏
    // JSON 都不是本迁移的输入（损坏面的用户提示归 RecentProjects::read 的
    // 降级路径），不跳过就会每次启动各误报一次「解析 projects.json 失败」
    // 的迁移 WARN，且永不自愈（workspaces.json 不会出现，守卫恒不短路）。
    let old_json = std::fs::read(&old_path).context("读取 projects.json 失败")?;
    let old_json = std::fs::read(&old_path).context("读取 projects.json 失败")?;
    let value: serde_json::Value = match serde_json::from_slice(&old_json) {
        Ok(v) => v,
        Err(_) => return Ok(false), // 损坏/异形 JSON：非 Phase 2 数据，交运行时读面处理
    };
    if !value
        .get("projects")
        .map(serde_json::Value::is_array)
        .unwrap_or(false)
    {
        return Ok(false);
    }
    let old_list: Phase2ProjectList =
        serde_json::from_value(value).context("解析 projects.json 失败")?;

    // 创建默认工作区
    let mut ws_list = WorkspaceList::default();
    let id = ws_list.create("默认工作区");

    // 迁移项目列表
    for proj in old_list.projects {
        let _ = ws_list.add_project(&id, &proj.path); // 忽略重复错误
    }

    // 设置为激活工作区
    ws_list.switch(&id).expect("切换默认工作区失败");

    // 写入新格式
    ws_list
        .write(&ws_path)
        .context("写入 workspaces.json 失败")?;

    // 备份旧文件（保留，允许用户回退）
    let backup_path = app_data_dir.join("projects.json.phase2-backup");
    std::fs::rename(&old_path, &backup_path).context("备份 projects.json 失败")?;

    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn test_migrate_from_projects_json() {
        let temp = TempDir::new().unwrap();
        let app_data = temp.path();

        // 创建旧格式 projects.json
        let projects_json = r#"{
            "projects": [
                {"path": "/path/to/project1"},
                {"path": "/path/to/project2"}
            ],
            "last_selected": 0
        }"#;
        std::fs::write(app_data.join("projects.json"), projects_json).unwrap();

        // 执行迁移
        let migrated = migrate_from_phase2(app_data).unwrap();
        assert!(migrated);

        // 验证 workspaces.json 生成
        let ws_list = WorkspaceList::read(&app_data.join("workspaces.json")).unwrap();
        assert_eq!(ws_list.workspaces.len(), 1);
        assert_eq!(ws_list.workspaces[0].name, "默认工作区");
        assert_eq!(ws_list.workspaces[0].projects.len(), 2);
        assert_eq!(ws_list.active_id, Some(ws_list.workspaces[0].id.clone()));

        // 验证 projects.json 备份
        assert!(app_data.join("projects.json.phase2-backup").exists());
    }

    #[test]
    fn test_no_migration_needed_workspace_exists() {
        let temp = TempDir::new().unwrap();
        let app_data = temp.path();

        // workspaces.json 已存在
        let ws_list = WorkspaceList::default();
        ws_list.write(&app_data.join("workspaces.json")).unwrap();

        let migrated = migrate_from_phase2(app_data).unwrap();
        assert!(!migrated); // 不需要迁移
    }

    #[test]
    fn test_no_migration_needed_no_old_data() {
        let temp = TempDir::new().unwrap();
        let app_data = temp.path();

        // 无任何文件
        let migrated = migrate_from_phase2(app_data).unwrap();
        assert!(!migrated); // 不需要迁移
    }

    /// 1719 号守卫回归：现役格式（{recent,last_opened}，projects.rs
    /// RecentProjects 同形）不得再触发 Phase 2 迁移，也不得改名/删改文件
    /// （此前每次启动误报一次「解析 projects.json 失败」WARN）。
    #[test]
    fn test_current_format_projects_json_skips_migration() {
        let temp = TempDir::new().unwrap();
        let app_data = temp.path();

        let current_json = r#"{
  "recent": [
    {
      "path": "/Users/demo/我的项目",
      "name": "我的项目"
    }
  ],
  "last_opened": "/Users/demo/我的项目"
}"#;
        std::fs::write(app_data.join("projects.json"), current_json).unwrap();

        let migrated = migrate_from_phase2(app_data).unwrap();
        assert!(!migrated); // 现役格式 → 不迁移
                            // 原文件原位保留（RecentProjects 读面继续可用）
        assert!(app_data.join("projects.json").exists());
        assert!(!app_data.join("projects.json.phase2-backup").exists());
        assert!(!app_data.join("workspaces.json").exists());
    }

    /// 损坏 JSON 同样跳过（非 Phase 2 数据；用户提示归 RecentProjects 读面
    /// 降级路径，迁移层不再每次启动重复报错）。
    #[test]
    fn test_garbage_projects_json_skips_migration() {
        let temp = TempDir::new().unwrap();
        let app_data = temp.path();

        std::fs::write(app_data.join("projects.json"), b"{not valid json").unwrap();

        let migrated = migrate_from_phase2(app_data).unwrap();
        assert!(!migrated);
        assert!(app_data.join("projects.json").exists());
        assert!(!app_data.join("workspaces.json").exists());
    }
}
