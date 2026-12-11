//! 运维面端点（72 号）：daemon 三条 + logs + doctor + radar 两条。
//!
//! 契约来源 `packages/studio/src/api/server.ts` L4463-L4536（daemon/logs）、
//! L6434-L6456（radar）、L6459-L6500（doctor）+ `packages/core/src/pipeline/
//! scheduler.ts`（cronToMs 间隔近似 + 写循环策略）。
//!
//! Scheduler 生命周期（72 号移植；111 号补 detection/webhook/失败维度聚类；
//! 540 号 verdict 化补齐八级判定+记债，与 TS scheduler.ts 对齐）：
//! - cronToMs 逐字（`*/N` 分/时 → 间隔，否则每日）；tick 重入跳过
//! - 写循环：日上限（YYYY-MM-DD 计数）+ active/outlining 书前 N 本并发 +
//!   每书 chaptersPerCycle 章（冷却 + 重试温度步进 + 八级判定链：
//!   重试窗口 → 记债 → 降债清零续写 / 暂停在已保存章节边界）
//! - radar tick：run_radar → 落盘（与 POST /radar/scan 同链）

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};

use crate::server::books_routes::BooksRuntime;

fn flat_error(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({ "error": message.into() }))).into_response()
}

// ── daemon：Scheduler 精简生命周期 ───────────────────────────────

struct SchedulerHandle {
    running: Arc<std::sync::atomic::AtomicBool>,
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

fn scheduler_slot() -> &'static Mutex<Option<SchedulerHandle>> {
    static SLOT: OnceLock<Mutex<Option<SchedulerHandle>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

/// daemon 配置段（project.ts daemon schema 默认值）。
#[derive(Debug, Clone)]
struct DaemonConfig {
    radar_cron: String,
    write_cron: String,
    max_concurrent_books: usize,
    chapters_per_cycle: usize,
    retry_delay_ms: u64,
    cooldown_after_chapter_ms: u64,
    max_chapters_per_day: usize,
    /// 检测自动改写环（111 号：inkos.json `detection` 节——enabled 才跑）。
    detection: Option<crate::models::project::DetectionConfig>,
    /// 通知通道（111 号：pause pipeline-error / diagnostic-alert webhook 事件）。
    notify_channels: Vec<crate::notify::NotifyChannel>,
    /// 质量门控（112 号：TS `daemon.qualityGates`——maxAuditRetries /
    /// retryTemperatureStep 活体消费；pauseAfterConsecutiveFailures 为 schema
    /// 残留面：TS scheduler 同构零消费，真实暂停阈值 = governance.
    /// maxConsecutiveDebts，540 号 verdict 化对齐）。
    quality_gates: crate::models::project::QualityGates,
}

impl DaemonConfig {
    fn from_raw(raw: Option<Value>) -> Self {
        let daemon = raw.as_ref().and_then(|config| config.get("daemon"));
        let get_str = |name: &str, default: &str| -> String {
            daemon
                .and_then(|d| d.get("schedule"))
                .and_then(|s| s.get(name))
                .or_else(|| daemon.and_then(|d| d.get(name)))
                .and_then(Value::as_str)
                .map(String::from)
                .unwrap_or_else(|| default.to_string())
        };
        let get_num = |name: &str, default: u64| -> u64 {
            daemon
                .and_then(|d| d.get(name))
                .and_then(Value::as_u64)
                .unwrap_or(default)
        };
        Self {
            radar_cron: get_str("radarCron", "0 */6 * * *"),
            write_cron: get_str("writeCron", "*/15 * * * *"),
            max_concurrent_books: (get_num("maxConcurrentBooks", 3) as usize).max(1),
            chapters_per_cycle: (get_num("chaptersPerCycle", 1) as usize).clamp(1, 20),
            retry_delay_ms: get_num("retryDelayMs", 30_000),
            cooldown_after_chapter_ms: get_num("cooldownAfterChapterMs", 10_000),
            max_chapters_per_day: (get_num("maxChaptersPerDay", 50) as usize).max(1),
            detection: raw
                .as_ref()
                .and_then(|config| config.get("detection"))
                .and_then(|value| serde_json::from_value(value.clone()).ok()),
            notify_channels: crate::notify::parse_notify_channels(
                raw.as_ref().and_then(|config| config.get("notify")),
            ),
            // 540 号纠偏：qualityGates 嵌在 daemon 节（TS ProjectConfigSchema
            // 的 daemon.qualityGates），此前读顶层键——用户配置被静默忽略。
            quality_gates: daemon
                .and_then(|d| d.get("qualityGates"))
                .and_then(|value| serde_json::from_value(value.clone()).ok())
                .unwrap_or_default(),
        }
    }
}

impl Default for DaemonConfig {
    fn default() -> Self {
        Self {
            radar_cron: "0 */6 * * *".to_string(),
            write_cron: "*/15 * * * *".to_string(),
            max_concurrent_books: 3,
            chapters_per_cycle: 1,
            retry_delay_ms: 30_000,
            cooldown_after_chapter_ms: 10_000,
            max_chapters_per_day: 50,
            detection: None,
            notify_channels: Vec::new(),
            quality_gates: crate::models::project::QualityGates::default(),
        }
    }
}

/// `cronToMs`（scheduler.ts 逐字）：`*/N` 分钟 / `0 */N` 小时 / 其它每日。
pub fn cron_to_ms(cron: &str) -> u64 {
    let parts: Vec<&str> = cron.split(' ').collect();
    if parts.len() < 5 {
        return 24 * 60 * 60 * 1000;
    }
    let minute = parts[0];
    let hour = parts[1];
    if let Some(interval) = minute.strip_prefix("*/") {
        return interval.parse::<u64>().unwrap_or(24 * 60 * 60) * 60 * 1000;
    }
    if let Some(interval) = hour.strip_prefix("*/") {
        return interval.parse::<u64>().unwrap_or(24) * 60 * 60 * 1000;
    }
    24 * 60 * 60 * 1000
}

fn today_key() -> String {
    // UTC 日期（TS toISOString().slice(0, 10)）。
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    crate::utils::utc_time::unix_to_utc_iso(secs, 0)[..10].to_string()
}

/// 写循环状态（Scheduler 内部 map 的进程级等价）。
#[derive(Default)]
struct WriteCycleState {
    consecutive_failures: HashMap<String, u32>,
    paused_books: HashSet<String>,
    daily_counts: HashMap<String, usize>,
    /// 失败维度聚类（111 号：bookId → dimension → count；≥3 → diagnostic-alert）。
    failure_dimensions: HashMap<String, HashMap<String, u32>>,
}

fn write_cycle_state() -> &'static Mutex<WriteCycleState> {
    static STATE: OnceLock<Mutex<WriteCycleState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(WriteCycleState::default()))
}

async fn write_one_chapter(
    runtime: &BooksRuntime,
    book_id: &str,
    temperature: Option<f64>,
) -> Result<(bool, u32, String, Vec<String>), String> {
    use crate::pipeline::write_next::{write_next_chapter, WriteNextConfig};
    crate::write_next_assembly!(runtime, agents, ctx);
    let config = WriteNextConfig::from_project(runtime.state.project_root()).await;
    // 530 号：写作链 craft 激活（与 run_draft 同款装配）。
    let available = crate::skills::external_loader::load_available_agent_skills(
        runtime.state.project_root(),
        &crate::server::skill_routes::env_skill_dirs_public(),
        crate::server::skill_routes::home_dir_public().as_deref(),
    )
    .await;
    let activations =
        crate::skills::production_bindings::writing_chain_activations(&available.skills);
    let result = crate::skills::production_bindings::scope_operation_skills(activations, async {
        write_next_chapter(
            &runtime.state,
            &agents,
            &ctx,
            &config,
            book_id,
            None,
            temperature,
            None,
        )
        .await
    })
    .await
    .map_err(|e| e.to_string())?;
    let success = result.status == "ready-for-review";
    // 失败维度聚类原料（TS auditResult.issues.map(category)）。
    let issue_categories: Vec<String> = result
        .audit_result
        .issues
        .iter()
        .map(|issue| issue.category.clone())
        .collect();
    Ok((
        success,
        result.chapter_number,
        result.status.to_string(),
        issue_categories,
    ))
}

async fn run_write_cycle(runtime: &BooksRuntime, config: &DaemonConfig) {
    let (cap_reached, max_per_day) = {
        let state = write_cycle_state()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        (
            state.daily_counts.get(&today_key()).copied().unwrap_or(0)
                >= config.max_chapters_per_day,
            config.max_chapters_per_day,
        )
    };
    if cap_reached {
        return;
    }
    let book_ids = runtime.state.list_books().await;
    let mut active_books = Vec::new();
    for book_id in book_ids {
        let paused = write_cycle_state()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .paused_books
            .contains(&book_id);
        if paused {
            continue;
        }
        if let Ok(config) = runtime.state.load_book_config(&book_id).await {
            if matches!(
                config.status,
                crate::models::book::BookStatus::Active
                    | crate::models::book::BookStatus::Outlining
            ) {
                active_books.push(book_id);
            }
        }
    }
    let books: Vec<String> = active_books
        .into_iter()
        .take(config.max_concurrent_books)
        .collect();

    let mut book_tasks = Vec::new();
    for book_id in books {
        let runtime = runtime.clone();
        let config = config.clone();
        book_tasks.push(tokio::spawn(async move {
            process_book(&runtime, &config, &book_id).await;
        }));
    }
    for task in book_tasks {
        let _ = task.await;
    }
    let _ = max_per_day;
}

/// 失败计数的 `Date.now().toString(36)` 等价（TS 记债 debtId 时间段）。
fn unix_millis_base36() -> String {
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut n = millis;
    let mut buf = Vec::new();
    while n > 0 {
        buf.push(DIGITS[(n % 36) as usize]);
        n /= 36;
    }
    buf.reverse();
    String::from_utf8(buf).unwrap_or_default()
}

async fn process_book(runtime: &BooksRuntime, config: &DaemonConfig, book_id: &str) {
    // 质量门控经 daemon.qualityGates（112 号；540 号读取位纠偏为 daemon 节）。
    let max_audit_retries = config.quality_gates.max_audit_retries;
    // 540 号：book 级治理方案一次载入（TS runWriteCycle → processBook 链同构；
    // TS server 活体不带 project 级 governance——project 段恒 None）。
    let book_governance = runtime
        .state
        .load_book_config(book_id)
        .await
        .ok()
        .and_then(|book| book.governance);

    for i in 0..config.chapters_per_cycle {
        if !scheduler_running() {
            return;
        }
        {
            let state = write_cycle_state()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.daily_counts.get(&today_key()).copied().unwrap_or(0)
                >= config.max_chapters_per_day
            {
                return;
            }
            if state.paused_books.contains(book_id) {
                return;
            }
        }
        if i > 0 && config.cooldown_after_chapter_ms > 0 {
            tokio::time::sleep(Duration::from_millis(config.cooldown_after_chapter_ms)).await;
        }

        // TS writeOneChapter：返回值 = 是否继续写下一章（成功或 defer-and-continue）。
        if !write_one_chapter_governed(runtime, config, book_id, book_governance.as_ref()).await {
            let failures = write_cycle_state()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .consecutive_failures
                .get(book_id)
                .copied()
                .unwrap_or(0);
            if failures <= max_audit_retries && config.retry_delay_ms > 0 {
                // 立即重试一次（TS processBook 重试分支；重试同样走完整判定链）。
                tokio::time::sleep(Duration::from_millis(config.retry_delay_ms)).await;
                if !write_one_chapter_governed(runtime, config, book_id, book_governance.as_ref())
                    .await
                {
                    break;
                }
            } else {
                break;
            }
        }
    }
}

/// TS `Scheduler.writeOneChapter`（540 号 verdict 化重构）：成功 → 清零失败计数 +
/// 日计数 + 检测环（仅成功后，111 号 runDetection 位）；审计未过 → 八级判定链
/// handle_audit_failure（返回值 = 是否续写）；异常 → onError + 判定链（章号 0、
/// 无维度）。
async fn write_one_chapter_governed(
    runtime: &BooksRuntime,
    config: &DaemonConfig,
    book_id: &str,
    book_governance: Option<&crate::models::quality_governance::GovernanceConfig>,
) -> bool {
    let failures = write_cycle_state()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .consecutive_failures
        .get(book_id)
        .copied()
        .unwrap_or(0);
    let temperature = if failures > 0 {
        Some((0.7 + failures as f64 * config.quality_gates.retry_temperature_step).min(1.2))
    } else {
        None
    };

    // (成功位, 本章产物, 审计失败维度)——TS onChapterComplete 在成功与
    // 审计未过两条路径都带真实章号/状态回调（异常路径才只走 onError）。
    match write_one_chapter(runtime, book_id, temperature).await {
        Ok((true, chapter_number, status, _categories)) => {
            {
                let mut state = write_cycle_state()
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                state.consecutive_failures.remove(book_id);
                let today = today_key();
                let count = state.daily_counts.get(&today).copied().unwrap_or(0) + 1;
                state.daily_counts.retain(|key, _| key == &today);
                state.daily_counts.insert(today, count);
            }
            // 检测自动改写环（111 号；仅成功审计后，TS runDetection 在
            // onChapterComplete 之前）。
            if let Some(detection) = &config.detection {
                if detection.enabled {
                    if let Err(error) =
                        run_detection(runtime, detection, book_id, chapter_number).await
                    {
                        runtime.hub.broadcast(
                            "daemon:error",
                            &json!({ "bookId": book_id, "error": error }),
                        );
                    }
                }
            }
            runtime.hub.broadcast(
                "daemon:chapter",
                &json!({ "bookId": book_id, "chapter": chapter_number, "status": status }),
            );
            true
        }
        Ok((false, chapter_number, status, issue_categories)) => {
            // 审计未过：先跑判定链（记债/暂停 webhook），再 onChapterComplete。
            let continues = handle_audit_failure(
                runtime,
                config,
                book_id,
                chapter_number,
                &issue_categories,
                book_governance,
            )
            .await;
            runtime.hub.broadcast(
                "daemon:chapter",
                &json!({ "bookId": book_id, "chapter": chapter_number, "status": status }),
            );
            continues
        }
        Err(error) => {
            runtime.hub.broadcast(
                "daemon:error",
                &json!({ "bookId": book_id, "error": error }),
            );
            handle_audit_failure(runtime, config, book_id, 0, &[], book_governance).await;
            false
        }
    }
}

/// TS `Scheduler.handleAuditFailure`（G3/337 号八级判定链；540 号补齐 Rust 侧）：
/// 失败计数 → 维度聚类告警 → 重试窗口内直接重试 → 窗口外八级判定 →
/// 记债（deferred/open）→ 降债清零续写 / 暂停在已保存章节边界。
/// 返回值 = 是否继续写下一章（true = defer-and-continue）。
async fn handle_audit_failure(
    runtime: &BooksRuntime,
    config: &DaemonConfig,
    book_id: &str,
    chapter_number: u32,
    issue_categories: &[String],
    book_governance: Option<&crate::models::quality_governance::GovernanceConfig>,
) -> bool {
    let failures = {
        let mut state = write_cycle_state()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let failures = state
            .consecutive_failures
            .entry(book_id.to_string())
            .or_insert(0);
        *failures += 1;
        *failures
    };
    let (policy, max_consecutive_debts) =
        crate::models::quality_governance::resolve_governance_policy(book_governance, None);

    // 失败维度聚类（111 号：任一维度 ≥3 → diagnostic-alert webhook）。
    if !issue_categories.is_empty() {
        let clustered: Vec<(String, u32)> = {
            let mut state = write_cycle_state()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let dimensions = state
                .failure_dimensions
                .entry(book_id.to_string())
                .or_default();
            for category in issue_categories {
                *dimensions.entry(category.clone()).or_insert(0) += 1;
            }
            dimensions
                .iter()
                .filter(|(_, count)| **count >= 3)
                .map(|(dimension, count)| (dimension.clone(), *count))
                .collect()
        };
        for (dimension, count) in clustered {
            crate::notify::dispatch_webhook_event(
                &config.notify_channels,
                &crate::notify::WebhookPayload {
                    event: "diagnostic-alert".to_string(),
                    book_id: book_id.to_string(),
                    chapter_number: (chapter_number > 0).then_some(chapter_number),
                    timestamp: crate::utils::utc_time::utc_now_iso(),
                    data: Some(json!({ "dimension": dimension, "failureCount": count })),
                },
            )
            .await;
        }
    }

    let max_audit_retries = config.quality_gates.max_audit_retries;
    if failures <= max_audit_retries {
        return false;
    }

    // G3/337 号八级判定——债务计数已含本轮失败（failures = consecutiveDebts+1 口径）。
    let verdict = crate::models::quality_governance::resolve_quality_verdict(
        &crate::models::quality_governance::QualityVerdictInput {
            passed: false,
            warning_count: 0,
            local_count: 0,
            structural_count: 0,
            unmet_obligations: 0,
            consecutive_debts: failures - 1,
            policy,
            max_consecutive_debts,
        },
    );

    if verdict.creates_debt() {
        // 记债入账（TS：MemoryDB(join(projectRoot,"books",bookId)).recordDebt；
        // 打不开库按 TS try/catch 口径走 onError 广播，不中断判定链）。
        let book_dir = runtime.state.project_root().join("books").join(book_id);
        let debt_id_topic = if chapter_number > 0 {
            chapter_number.to_string()
        } else {
            failures.to_string()
        };
        let debt = crate::state::memory_db::StoredQualityDebt {
            debt_id: format!("debt-{book_id}-{debt_id_topic}-{}", unix_millis_base36()),
            book_id: book_id.to_string(),
            chapter: i64::from(chapter_number),
            issue_category: issue_categories
                .first()
                .cloned()
                .unwrap_or_else(|| "audit-failure".to_string()),
            severity: "critical".to_string(),
            status: if verdict == crate::models::quality_governance::QualityVerdict::ReplanRequired
            {
                "open"
            } else {
                "deferred"
            }
            .to_string(),
            created_at: crate::utils::utc_time::utc_now_iso(),
            follow_up_note: format!(
                "verdict={}; categories={}",
                verdict.as_str(),
                issue_categories
                    .iter()
                    .take(5)
                    .cloned()
                    .collect::<Vec<_>>()
                    .join(",")
            ),
        };
        // 764 号：sqlite 写移出 runtime 线程（debt owned 跨线程；JoinError
        // 并入同一 daemon:error 广播，语义=记录失败不中断）。
        let recorded = tokio::task::spawn_blocking({
            let book_dir = book_dir.clone();
            move || {
                crate::state::memory_db::MemoryDb::open(&book_dir)
                    .and_then(|db| db.record_debt(&debt))
            }
        })
        .await
        .unwrap_or_else(|join_error| Err(crate::EngineError::Constraint(join_error.to_string())));
        if let Err(error) = recorded {
            runtime.hub.broadcast(
                "daemon:error",
                &json!({ "bookId": book_id, "error": error.to_string() }),
            );
        }
    }

    if matches!(
        verdict,
        crate::models::quality_governance::QualityVerdict::LocalPatchPlan
            | crate::models::quality_governance::QualityVerdict::PatchableObligationGap
    ) {
        return false;
    }
    if verdict.continues_pipeline() {
        // defer-and-continue：降债继续——清空失败计数，本书写下一章不中断。
        write_cycle_state()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .consecutive_failures
            .remove(book_id);
        return true;
    }

    // stop-for-replan / replan-required：暂停在已保存章节边界。
    let reason = format!(
        "verdict={}; {failures} consecutive audit failures (threshold: {max_consecutive_debts})",
        verdict.as_str()
    );
    write_cycle_state()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .paused_books
        .insert(book_id.to_string());
    // pipeline-error webhook（111 号；540 号起 data 带 verdict 字段，对齐 TS）。
    crate::notify::dispatch_webhook_event(
        &config.notify_channels,
        &crate::notify::WebhookPayload {
            event: "pipeline-error".to_string(),
            book_id: book_id.to_string(),
            chapter_number: (chapter_number > 0).then_some(chapter_number),
            timestamp: crate::utils::utc_time::utc_now_iso(),
            data: Some(json!({
                "reason": reason,
                "consecutiveFailures": failures,
                "verdict": verdict.as_str(),
            })),
        },
    )
    .await;
    false
}

/// `Scheduler.runDetection`（111 号）：读章文 → 单章检测 → 不过且 autoRewrite
/// → detect-and-rewrite 环（anti-detect 重写 + 重测 + history 落盘）。
async fn run_detection(
    runtime: &BooksRuntime,
    config: &crate::models::project::DetectionConfig,
    book_id: &str,
    chapter_number: u32,
) -> Result<(), String> {
    let book_dir = runtime.state.book_dir(book_id);
    // readChapterContent：687 号数值等值定位（TS findChapterFileByNumber 镜像）。
    let chapters_dir = book_dir.join("chapters");
    let chapter_file =
        crate::state::chapter_filename::resolve_chapter_file(&chapters_dir, chapter_number)
            .await
            .ok_or_else(|| format!("chapter {chapter_number} file not found"))?;
    let chapter_content = tokio::fs::read_to_string(chapters_dir.join(&chapter_file))
        .await
        .map_err(|e| e.to_string())?;
    // 925 号：检测链换有界客户端（零超时 Client::new() 为无界请求族漏网
    // 面——检测端点挂起=写作任务检测段无限挂死）；1575 谓词钉实际请求目标。
    let client = crate::pipeline::detection_runner::detection_http_client(&config.api_url);
    let det = crate::pipeline::detection_runner::detect_chapter(
        &client,
        config,
        &chapter_content,
        chapter_number,
    )
    .await?;
    if !det.passed && config.auto_rewrite {
        let book = runtime
            .state
            .load_book_config(book_id)
            .await
            .map_err(|e| e.to_string())?;
        let router = runtime.effective_router().await;
        let reviser_chat = crate::llm::agent_router::RoutedAgent {
            router: router.clone(),
            agent: "reviser",
        };
        let reviser_ports = crate::server::books_routes::AgentCtxPorts::new(runtime);
        crate::pipeline::detection_runner::detect_and_rewrite(
            &client,
            config,
            &reviser_chat,
            &reviser_ports.reviser_ctx(),
            &book_dir,
            &chapter_content,
            chapter_number,
            Some(&book.genre),
        )
        .await?;
    }
    Ok(())
}

fn scheduler_running() -> bool {
    scheduler_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .as_ref()
        .is_some_and(|handle| handle.running.load(std::sync::atomic::Ordering::SeqCst))
}

async fn run_radar_scan_and_save(runtime: &BooksRuntime) -> Result<Value, String> {
    let result = crate::agents::radar::run_radar(&*runtime.effective_router().await).await?;
    let value = serde_json::to_value(&result).unwrap_or(Value::Null);
    save_radar_scan(runtime.state.project_root(), &value).await?;
    Ok(value)
}

// ── daemon 端点 ─────────────────────────────────────────────────

pub async fn get_daemon(State(_runtime): State<BooksRuntime>) -> impl IntoResponse {
    Json(json!({ "running": scheduler_running() }))
}

pub async fn post_daemon_start(State(runtime): State<BooksRuntime>) -> impl IntoResponse {
    if scheduler_running() {
        return flat_error(StatusCode::BAD_REQUEST, "Daemon already running");
    }
    let config = DaemonConfig::from_raw(
        crate::server::project_config_routes::load_raw_config(runtime.state.project_root()).await,
    );
    let running = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let flag = running.clone();

    // 写循环（立即一轮 + 间隔 tick）。
    let write_runtime = runtime.clone();
    let write_config = config.clone();
    let write_flag = running.clone();
    let write_task = tokio::spawn(async move {
        let interval = Duration::from_millis(cron_to_ms(&write_config.write_cron));
        loop {
            if !write_flag.load(std::sync::atomic::Ordering::SeqCst) {
                break;
            }
            run_write_cycle(&write_runtime, &write_config).await;
            let mut waited = Duration::ZERO;
            while waited < interval {
                if !write_flag.load(std::sync::atomic::Ordering::SeqCst) {
                    return;
                }
                let step = Duration::from_millis(500);
                tokio::time::sleep(step).await;
                waited += step;
            }
        }
    });

    // radar tick（间隔轮询；单飞重入跳过由 tick 间隔保证——与 TS inFlight 等价简化）。
    let radar_runtime = runtime.clone();
    let radar_config = config.clone();
    let radar_flag = running.clone();
    let radar_task = tokio::spawn(async move {
        let _ = radar_config;
        let interval = Duration::from_millis(cron_to_ms(&radar_config.radar_cron));
        loop {
            let mut elapsed = Duration::ZERO;
            while elapsed < interval {
                if !radar_flag.load(std::sync::atomic::Ordering::SeqCst) {
                    return;
                }
                let step = Duration::from_millis(500);
                tokio::time::sleep(step).await;
                elapsed += step;
            }
            if let Err(error) = run_radar_scan_and_save(&radar_runtime).await {
                radar_runtime.hub.broadcast(
                    "daemon:error",
                    &json!({ "bookId": "radar", "error": error }),
                );
            }
        }
    });

    scheduler_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .replace(SchedulerHandle {
            running: flag,
            tasks: vec![write_task, radar_task],
        });
    runtime.hub.broadcast("daemon:started", &json!({}));
    (StatusCode::OK, Json(json!({ "ok": true, "running": true }))).into_response()
}

pub async fn post_daemon_stop(State(runtime): State<BooksRuntime>) -> impl IntoResponse {
    let stopped = {
        let mut slot = scheduler_slot()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match slot.as_ref() {
            Some(handle) if handle.running.load(std::sync::atomic::Ordering::SeqCst) => {
                handle
                    .running
                    .store(false, std::sync::atomic::Ordering::SeqCst);
                let handle = slot.take().expect("as_ref 已验证");
                for task in handle.tasks {
                    task.abort();
                }
                true
            }
            _ => false,
        }
    };
    if !stopped {
        return flat_error(StatusCode::BAD_REQUEST, "Daemon not running");
    }
    runtime.hub.broadcast("daemon:stopped", &json!({}));
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "running": false })),
    )
        .into_response()
}

// ── logs ────────────────────────────────────────────────────────

pub async fn get_logs(State(runtime): State<BooksRuntime>) -> impl IntoResponse {
    let path = runtime.state.project_root().join("inkos.log");
    let Ok(content) = tokio::fs::read_to_string(&path).await else {
        return Json(json!({ "entries": [] })).into_response();
    };
    let lines: Vec<&str> = content.trim().split('\n').collect();
    let tail: Vec<&str> = if lines.len() > 100 {
        lines[lines.len() - 100..].to_vec()
    } else {
        lines
    };
    let entries: Vec<Value> = tail
        .iter()
        .map(|line| match serde_json::from_str::<Value>(line) {
            Ok(value) => value,
            Err(_) => json!({ "message": line }),
        })
        .collect();
    Json(json!({ "entries": entries })).into_response()
}

// ── radar 存储与端点 ────────────────────────────────────────────

fn radar_timestamp_for_filename(value: &str) -> String {
    // ISO 时间戳的 `[:.]` → `-`；无效回退当前。
    let timestamp = if value.is_empty() {
        crate::utils::utc_time::utc_now_iso()
    } else {
        value.to_string()
    };
    timestamp.replace([':', '.'], "-")
}

pub async fn save_radar_scan(root: &Path, result: &Value) -> Result<String, String> {
    let radar_dir = root.join("radar");
    tokio::fs::create_dir_all(&radar_dir)
        .await
        .map_err(|e| e.to_string())?;
    let timestamp = result
        .get("timestamp")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let file_name = format!("scan-{}.json", radar_timestamp_for_filename(timestamp));
    let file_path = radar_dir.join(&file_name);
    let payload = format!(
        "{}\n",
        serde_json::to_string_pretty(result).unwrap_or_default()
    );
    crate::utils::atomic_file_set::write_file_atomic(&file_path, &payload)
        .await
        .map_err(|e| e.to_string())?;
    Ok(file_path.to_string_lossy().to_string())
}

pub async fn load_radar_history(root: &Path) -> Result<Vec<Value>, String> {
    let radar_dir = root.join("radar");
    let mut files: Vec<String> = Vec::new();
    // TS `loadRadarHistory`：目录缺失 catch 后返回空数组（200 {items:[]}）——
    // 此前 Err 上抛为 500，与 TS 契约偏差（286 号）。
    let mut entries = match tokio::fs::read_dir(&radar_dir).await {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.to_string()),
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        if let Ok(name) = entry.file_name().into_string() {
            files.push(name);
        }
    }
    let mut scans: Vec<Value> = Vec::new();
    for file in files {
        if !(file.starts_with("scan-") && file.ends_with(".json")) {
            continue;
        }
        let Ok(raw) = tokio::fs::read_to_string(radar_dir.join(&file)).await else {
            continue;
        };
        let Ok(result) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let timestamp = result
            .get("timestamp")
            .and_then(Value::as_str)
            .map(String::from)
            .unwrap_or_else(|| {
                file.trim_start_matches("scan-")
                    .trim_end_matches(".json")
                    .to_string()
            });
        let market_summary = result
            .get("marketSummary")
            .and_then(Value::as_str)
            .unwrap_or_default();
        scans.push(json!({
            "file": file,
            "timestamp": timestamp,
            "marketSummary": market_summary,
            "summaryPreview": market_summary.chars().take(100).collect::<String>(),
            "result": result,
        }));
    }
    scans.sort_by(|a, b| {
        let a = a["file"].as_str().unwrap_or_default();
        let b = b["file"].as_str().unwrap_or_default();
        b.cmp(a)
    });
    Ok(scans)
}

pub async fn post_radar_scan(State(runtime): State<BooksRuntime>) -> impl IntoResponse {
    runtime.hub.broadcast("radar:start", &json!({}));
    match run_radar_scan_and_save(&runtime).await {
        Ok(result) => {
            runtime
                .hub
                .broadcast("radar:complete", &json!({ "result": result }));
            (StatusCode::OK, Json(result)).into_response()
        }
        Err(message) => {
            runtime
                .hub
                .broadcast("radar:error", &json!({ "error": message }));
            flat_error(StatusCode::INTERNAL_SERVER_ERROR, message)
        }
    }
}

/// G14a/335 号"选后再析"第一步：免费扫榜，不调 LLM、不落历史。
pub async fn post_radar_rankings(State(runtime): State<BooksRuntime>) -> impl IntoResponse {
    let _ = runtime;
    let rankings = crate::agents::radar::fetch_rankings().await;
    Json(json!({ "rankings": rankings })).into_response()
}

/// G14a/335 号第二步：勾选范围后分析（selection 可省 = 全量）。
#[derive(Debug, serde::Deserialize)]
pub struct RadarAnalyzeBody {
    #[serde(default)]
    pub selection: Option<crate::agents::radar::RadarSelection>,
}

pub async fn post_radar_analyze(
    State(runtime): State<BooksRuntime>,
    body: crate::server::OptionalJson<RadarAnalyzeBody>,
) -> impl IntoResponse {
    runtime.hub.broadcast("radar:start", &json!({}));
    let selection = body.into_inner().and_then(|b| b.selection);
    let result = async {
        let rankings = crate::agents::radar::fetch_rankings().await;
        crate::agents::radar::run_radar_analyze(
            &*runtime.effective_router().await,
            &rankings,
            selection.as_ref(),
        )
        .await
    }
    .await;
    match result {
        Ok(result) => {
            let value = serde_json::to_value(&result).unwrap_or(json!({}));
            if let Err(error) = save_radar_scan(runtime.state.project_root(), &value).await {
                runtime
                    .hub
                    .broadcast("radar:error", &json!({ "error": error }));
            }
            runtime
                .hub
                .broadcast("radar:complete", &json!({ "result": value }));
            (StatusCode::OK, Json(value)).into_response()
        }
        Err(message) => {
            runtime
                .hub
                .broadcast("radar:error", &json!({ "error": message }));
            flat_error(StatusCode::INTERNAL_SERVER_ERROR, message)
        }
    }
}

pub async fn get_radar_history(State(runtime): State<BooksRuntime>) -> impl IntoResponse {
    match load_radar_history(runtime.state.project_root()).await {
        Ok(items) => (StatusCode::OK, Json(json!({ "items": items }))).into_response(),
        Err(message) => flat_error(StatusCode::INTERNAL_SERVER_ERROR, message),
    }
}

// ── doctor ──────────────────────────────────────────────────────

/// G5/351 号：统一拆书面——聚合 + 落盘 story/deconstruction/{name}.md。
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeconstructBody {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub depth: Option<String>,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub top_characters: Option<usize>,
    #[serde(default)]
    pub chapters: Vec<crate::utils::deconstruction::DeconChapter>,
    #[serde(default)]
    pub publish: bool,
}

pub async fn post_deconstruct(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path(book_id): axum::extract::Path<String>,
    Json(body): Json<DeconstructBody>,
) -> impl IntoResponse {
    if body.chapters.is_empty() {
        return flat_error(
            StatusCode::BAD_REQUEST,
            String::from("chapters is required"),
        );
    }
    // 957 号：与 TS 对齐 trim（`.filter(|n| !n.trim().is_empty())` 保留原串导致
    // Rust 腿文件名可带首尾空白——名字直拼 `{name}.md`，含空白名写盘即与 TS 产物
    // 名不同源）；随后过规范段判据——穿越名（`../../secrets`）写出项目根。
    let name = body
        .name
        .clone()
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| format!("decon-{}", crate::interaction::session::utc_now_ms()));
    if !crate::utils::is_safe_book_id(&name) {
        return flat_error(StatusCode::BAD_REQUEST, String::from("invalid export name"));
    }
    let depth = body.depth.clone().unwrap_or_else(|| "full".into());
    let language = body.language.clone().unwrap_or_else(|| "zh".into());

    let result = crate::utils::deconstruction::build_deconstruction_export(
        &body.chapters,
        &depth,
        &language,
        body.top_characters,
    );
    let story_dir = runtime
        .state
        .project_root()
        .join("books")
        .join(&book_id)
        .join("story")
        .join("deconstruction");
    if let Err(error) = tokio::fs::create_dir_all(&story_dir).await {
        return flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
    }
    let out_path = story_dir.join(format!("{name}.md"));
    if let Err(error) =
        crate::utils::atomic_file_set::write_file_atomic(&out_path, &result.markdown).await
    {
        return flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
    }

    // 可选发布：产物写入项目材料池（.inkos/materials/），供参考资料绑定。
    let mut published_material_id: Option<String> = None;
    if body.publish {
        // 705 号：清洗语义镜像 fork TS 正则 [^\w-]（\w=ASCII 词字符）——
        // is_alphanumeric 的 Unicode 口径会保留 CJK，材料 id 跨端分叉
        // （同名发布落盘文件名不一致），中文书名场景为常态输入。
        let material_id = format!("decon-{book_id}-{name}").replace(
            |c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '_'),
            "-",
        );
        let trimmed: String = material_id.chars().take(64).collect();
        let materials_dir = runtime
            .state
            .project_root()
            .join(".inkos")
            .join("materials");
        let _ = tokio::fs::create_dir_all(&materials_dir).await;
        let _ = crate::utils::atomic_file_set::write_file_atomic(
            &materials_dir.join(format!("{trimmed}.md")),
            &result.markdown,
        )
        .await;
        let manifest = json!({
            "id": trimmed,
            "title": name,
            "kind": "text",
            "purpose": "reference",
            "source": "deconstruction",
            "mimeType": "text/markdown",
            "markdownPath": format!(".inkos/materials/{trimmed}.md"),
        });
        let _ = crate::utils::atomic_file_set::write_file_atomic(
            &materials_dir.join(format!("{trimmed}.json")),
            &serde_json::to_string_pretty(&manifest).unwrap_or_default(),
        )
        .await;
        published_material_id = Some(trimmed);
    }

    // 705 号：响应包络镜像 fork TS 原实现——顶层 dossiers/pacing/markdown
    // （不含 index 内部字段），publishedMaterialId 缺省省键非显式 null
    // （DeconstructPanel 消费顶层 markdown/publishedMaterialId；
    // 此前 {result} 嵌套+恒 null 键为无消费方背书的私自形状）。
    let mut payload = json!({
        "dossiers": serde_json::to_value(&result.dossiers).unwrap_or(Value::Array(Vec::new())),
        "pacing": serde_json::to_value(&result.pacing).unwrap_or(json!(null)),
        "markdown": result.markdown,
        "path": format!(".inkos/../books/{book_id}/story/deconstruction/{name}.md"),
    });
    if let Some(id) = &published_material_id {
        payload["publishedMaterialId"] = json!(id);
    }
    (StatusCode::OK, Json(payload)).into_response()
}

/// G6/354 号：方向候选批量生成（灵感卡 → LLM → 候选数组）。
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectionCandidatesBody {
    pub inspiration: crate::models::director::InspirationCard,
    #[serde(default)]
    pub count: Option<usize>,
    #[serde(default)]
    pub exclude_titles: Vec<String>,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub asset_refs: Vec<AssetRef>,
}

/// R4/364 号：库资产引用（kind+id）。
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetRef {
    pub kind: String,
    pub id: String,
}

pub async fn post_direction_candidates(
    State(runtime): State<BooksRuntime>,
    Json(body): Json<DirectionCandidatesBody>,
) -> impl IntoResponse {
    runtime.hub.broadcast("director:start", &json!({}));
    let count = body.count.unwrap_or(3).clamp(2, 5);
    // R4/364 号：可选挂载三库资产 guidance（refs 命中库资产 → 渲染参考块）。
    let mut asset_guidance: Option<String> = None;
    if !body.asset_refs.is_empty() {
        let language = crate::utils::language::infer_language(body.language.as_deref());
        let mut matched: Vec<crate::utils::asset_library::LibraryAsset> = Vec::new();
        for reference in body.asset_refs.iter().take(6) {
            let Some(kind) = crate::utils::asset_library::AssetKind::parse(&reference.kind) else {
                continue;
            };
            let (assets, _) =
                crate::utils::asset_library::list_assets(runtime.state.project_root(), kind)
                    .unwrap_or_else(|_| (Vec::new(), false));
            if let Some(hit) = assets.iter().find(|asset| asset.id == reference.id) {
                matched.push(hit.clone());
            }
        }
        asset_guidance =
            crate::utils::asset_library::render_asset_guidance_block(&matched, language);
    }
    let prompt = crate::models::director::build_direction_candidates_prompt(
        &body.inspiration,
        count,
        &body.exclude_titles,
        body.language.as_deref(),
        asset_guidance.as_deref(),
    );
    let system = if body.language.as_deref() == Some("en") {
        "You are the story director."
    } else {
        "你是故事导演。"
    };
    let response = runtime
        .effective_router()
        .await
        .chat(
            "director",
            vec![
                crate::llm::provider::LLMMessage {
                    role: crate::llm::provider::LLMRole::System,
                    content: system.to_string(),
                    tool_calls: None,
                    tool_call_id: None,
                },
                crate::llm::provider::LLMMessage {
                    role: crate::llm::provider::LLMRole::User,
                    content: prompt,
                    tool_calls: None,
                    tool_call_id: None,
                },
            ],
            0.8,
            None,
        )
        .await;
    match response {
        Ok(completion) => {
            let directions = crate::models::director::parse_direction_candidates(
                &completion.content,
                &body.exclude_titles,
            );
            runtime
                .hub
                .broadcast("director:complete", &json!({ "count": directions.len() }));
            (StatusCode::OK, Json(json!({ "directions": directions }))).into_response()
        }
        Err(error) => {
            runtime
                .hub
                .broadcast("director:error", &json!({ "error": error }));
            flat_error(StatusCode::INTERNAL_SERVER_ERROR, error)
        }
    }
}

/// G6/353 号：导演会话读取（.inkos/director/{bookId}.json；缺省 null）+ 续跑建议。
pub async fn get_director(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path(book_id): axum::extract::Path<String>,
) -> impl IntoResponse {
    let path = runtime
        .state
        .project_root()
        .join(".inkos")
        .join("director")
        .join(format!("{book_id}.json"));
    let session = tokio::fs::read_to_string(&path)
        .await
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
    let saved_chapters = runtime
        .state
        .load_chapter_index(&book_id)
        .await
        .map(|index| index.len() as i64)
        .unwrap_or(0);
    let resume_advice = crate::utils::resume_advice::format_resume_hint(saved_chapters, Some("en"));
    (
        StatusCode::OK,
        Json(json!({ "session": session, "savedChapters": saved_chapters, "resumeAdvice": resume_advice })),
    )
        .into_response()
}

/// G6/353 号：保存导演会话（合并写回；runMode 白名单校验）。
#[derive(Debug, serde::Deserialize)]
pub struct PutDirectorBody {
    #[serde(default)]
    pub patch: Value,
}

pub async fn put_director(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path(book_id): axum::extract::Path<String>,
    Json(body): Json<PutDirectorBody>,
) -> impl IntoResponse {
    const ALLOWED: [&str; 6] = [
        "inspiration",
        "directions",
        "selectedDirection",
        "runMode",
        "stage",
        "plan",
    ];
    if let Some(mode) = body.patch.get("runMode").and_then(Value::as_str) {
        if !["ready-stop", "range", "full-book"].contains(&mode) {
            return flat_error(StatusCode::BAD_REQUEST, String::from("invalid runMode"));
        }
    }
    let dir = runtime.state.project_root().join(".inkos").join("director");
    if let Err(error) = tokio::fs::create_dir_all(&dir).await {
        return flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
    }
    let path = dir.join(format!("{book_id}.json"));
    let mut session: Value = tokio::fs::read_to_string(&path)
        .await
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_else(|| json!({ "bookId": book_id }));
    if let (Some(session_obj), Some(patch_obj)) = (session.as_object_mut(), body.patch.as_object())
    {
        for (key, value) in patch_obj {
            if ALLOWED.contains(&key.as_str()) {
                session_obj.insert(key.clone(), value.clone());
            }
        }
        session_obj.insert(
            "updatedAt".into(),
            json!(crate::interaction::session::utc_now_ms()),
        );
        session_obj
            .entry("bookId".to_string())
            .or_insert_with(|| json!(book_id));
    }
    let serialized = serde_json::to_string_pretty(&session).unwrap_or_default();
    if let Err(error) = crate::utils::atomic_file_set::write_file_atomic(&path, &serialized).await {
        return flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
    }
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "session": session })),
    )
        .into_response()
}

/// G1/349 号：混合检索（FTS5 + 可选向量 RRF 融合；无 embedding 配置 → 纯 FTS5）。
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HybridSearchBody {
    #[serde(default)]
    pub query: String,
    #[serde(default)]
    pub k: Option<usize>,
    #[serde(default)]
    pub embedding: Option<crate::utils::semantic_retrieval::EmbeddingConfig>,
    #[serde(default, rename = "apiKeyEnv")]
    pub api_key_env: Option<String>,
}

pub async fn post_hybrid_search(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path(book_id): axum::extract::Path<String>,
    Json(body): Json<HybridSearchBody>,
) -> impl IntoResponse {
    let query = body.query.trim().to_string();
    if query.is_empty() {
        return flat_error(StatusCode::BAD_REQUEST, String::from("query is required"));
    }
    let k = body.k.unwrap_or(10).clamp(1, 50);
    let book_dir = runtime.state.project_root().join("books").join(&book_id);
    let db_path = book_dir.join("story").join("memory.db");
    if !db_path.exists() {
        return (
            StatusCode::OK,
            Json(json!({ "fts": [], "semantic": [], "fused": [], "mode": "fts5-fallback" })),
        )
            .into_response();
    }

    let scope = "story-memory".to_string();
    // 765 号：FTS5 索引构建+查询移出 runtime 线程（独立 rusqlite 连接；
    // search 无失败态，仅连接/migrate 可失败）。
    let fts_hits = tokio::task::spawn_blocking({
        let db_path = db_path.clone();
        let query = query.clone();
        move || -> Result<Vec<crate::utils::local_search::SearchHit>, String> {
            let index =
                crate::utils::local_search::LocalSearchIndex::new(db_path.to_str().unwrap_or(""))
                    .map_err(|error| error.to_string())?;
            Ok(index.search(
                &query,
                &crate::utils::local_search::SearchOptions {
                    scope: &scope,
                    kinds: &[],
                    limit: k * 2,
                    max_limit: crate::utils::context_tier::SEARCH_LIMIT_CEILING,
                },
            ))
        }
    })
    .await;
    let fts_hits = match fts_hits {
        Ok(Ok(hits)) => hits,
        Ok(Err(error)) => return flat_error(StatusCode::INTERNAL_SERVER_ERROR, error),
        Err(error) => return flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };

    let fts_ranked: Vec<Value> = fts_hits
        .iter()
        // 520 号：对齐 TS 响应形状 {id, score, source, title}（rank 为 TS 端
        // ftsRanked 内部产物，不入契约响应）。
        .map(|hit| {
            json!({ "id": hit.id, "score": hit.score, "source": hit.source, "title": hit.title })
        })
        .collect();

    // embedding 可选：请求体带配置 → 语义召回；失败降级 fts5-fallback。
    let mut semantic_ranked: Vec<Value> = Vec::new();
    let mut mode = "fts5-fallback";
    if let Some(embedding) = &body.embedding {
        let semantic = async {
            let api_key = body
                .api_key_env
                .as_ref()
                .and_then(|env| std::env::var(env).ok())
                .unwrap_or_default();
            let query_vectors = crate::utils::semantic_retrieval::embed_batch(
                embedding,
                std::slice::from_ref(&query),
                Some(&api_key),
            )
            .await?;
            let query_vector = query_vectors.first().ok_or("empty embedding")?;
            // 764 号：chunk 向量全量读移出 runtime 线程。
            let chunks = tokio::task::spawn_blocking({
                let book_dir = book_dir.clone();
                move || {
                    crate::state::memory_db::MemoryDb::open(&book_dir)
                        .and_then(|db| db.list_chunk_vectors())
                }
            })
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
            let chunk_inputs: Vec<crate::utils::semantic_retrieval::ChunkVector> = chunks
                .iter()
                .map(|chunk| crate::utils::semantic_retrieval::ChunkVector {
                    id: chunk.chunk_id.clone(),
                    vector: chunk.vector.clone(),
                })
                .collect();
            let scored = crate::utils::semantic_retrieval::top_k_by_similarity(
                query_vector,
                &chunk_inputs,
                k * 2,
            );
            Ok::<Vec<Value>, String>(
                scored
                    .iter()
                    .enumerate()
                    .map(|(i, hit)| json!({ "id": hit.id, "rank": i + 1 }))
                    .collect(),
            )
        };
        match semantic.await {
            Ok(ranked) => {
                semantic_ranked = ranked;
                mode = "semantic";
            }
            Err(_) => mode = "fts5-fallback",
        }
    }

    let semantic_for_rrf: Vec<crate::utils::semantic_retrieval::RankedHit> = semantic_ranked
        .iter()
        .map(|entry| crate::utils::semantic_retrieval::RankedHit {
            id: entry["id"].as_str().unwrap_or_default().to_string(),
            rank: entry["rank"].as_i64().unwrap_or(0),
        })
        .collect();
    // 520 号：rank 已从响应形状移除，RRF 用 enumerate 重建名次。
    let fts_for_rrf: Vec<crate::utils::semantic_retrieval::RankedHit> = fts_ranked
        .iter()
        .enumerate()
        .map(|(i, entry)| crate::utils::semantic_retrieval::RankedHit {
            id: entry["id"].as_str().unwrap_or_default().to_string(),
            rank: i as i64 + 1,
        })
        .collect();
    // 959 号：RRF 签名为 (semantic_ranking, fts_ranking, k)——349 号起本调用面实参
    // 倒置（TS 端同患），纯词法命中被标 sources=["semantic"]：召回测试面板在
    //「词法降级」模式下把词法命中显示为「·语义」。分数对称（1/(k+rank) 累加）不变。
    let fused = crate::utils::semantic_retrieval::reciprocal_rank_fusion(
        &semantic_for_rrf,
        &fts_for_rrf,
        60,
    );

    (
        StatusCode::OK,
        Json(json!({
            "fts": fts_ranked,
            "semantic": semantic_ranked,
            "fused": fused,
            "mode": mode,
        })),
    )
        .into_response()
}

/// G16/346 号：读项目级任务路由（.inkos/task-routing.json；缺省 null）。
pub async fn get_task_routing(State(runtime): State<BooksRuntime>) -> impl IntoResponse {
    let path = runtime
        .state
        .project_root()
        .join(".inkos")
        .join("task-routing.json");
    match tokio::fs::read_to_string(&path).await {
        Ok(raw) => match serde_json::from_str::<Value>(&raw) {
            Ok(routing) => (StatusCode::OK, Json(json!({ "routing": routing }))).into_response(),
            Err(_) => (StatusCode::OK, Json(json!({ "routing": Value::Null }))).into_response(),
        },
        Err(_) => (StatusCode::OK, Json(json!({ "routing": Value::Null }))).into_response(),
    }
}

/// G16/346 号：保存项目级任务路由（原子落盘 .inkos/task-routing.json）。
pub async fn put_task_routing(
    State(runtime): State<BooksRuntime>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let Some(routing) = body.get("routing") else {
        return flat_error(StatusCode::BAD_REQUEST, String::from("routing is required"));
    };
    if !routing.is_object() {
        return flat_error(
            StatusCode::BAD_REQUEST,
            String::from("routing must be an object"),
        );
    }
    let dir = runtime.state.project_root().join(".inkos");
    if let Err(error) = tokio::fs::create_dir_all(&dir).await {
        return flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
    }
    let raw = match serde_json::to_string_pretty(routing) {
        Ok(raw) => raw,
        Err(error) => return flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    match crate::utils::atomic_file_set::write_file_atomic(&dir.join("task-routing.json"), &raw)
        .await
    {
        Ok(()) => (
            StatusCode::OK,
            Json(json!({ "ok": true, "routing": routing })),
        )
            .into_response(),
        Err(error) => flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

/// G7b/343 号：名册候选确认卡（章摘要 characters 比对名册）。
pub async fn get_roster_candidates(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path(book_id): axum::extract::Path<String>,
) -> impl IntoResponse {
    let book_dir = runtime.state.project_root().join("books").join(&book_id);
    let db_path = book_dir.join("story").join("memory.db");
    if !db_path.exists() {
        return (
            StatusCode::OK,
            Json(json!({ "cards": [], "candidates": [], "rosterExists": false, "currentChapter": 0 })),
        )
            .into_response();
    }
    // 763 号：名册读取不依赖 db 结果，提到同步闭包前异步读。
    // 764 号：db 查询（summaries 全量）+纯投影移入 spawn_blocking。
    let roster_path = book_dir.join("story").join("entity_roster.md");
    let (roster, roster_exists) = match tokio::fs::read_to_string(&roster_path).await {
        Ok(raw) => (crate::utils::entity_roster::parse_entity_roster(&raw), true),
        Err(_) => (Vec::new(), false),
    };
    let result =
        tokio::task::spawn_blocking(move || -> Result<serde_json::Value, crate::EngineError> {
            let db = crate::state::memory_db::MemoryDb::open(&book_dir)?;
            let summaries = db.get_summaries(1, 100_000)?;
            let current_chapter = summaries
                .iter()
                .map(|s| s.chapter)
                .max()
                .map(|last| last + 1)
                .unwrap_or(1);
            let candidates = crate::utils::entity_roster::extract_character_candidates(
                &summaries
                    .iter()
                    .map(|s| (s.chapter, s.characters.clone()))
                    .collect::<Vec<_>>(),
            );
            let cards =
                crate::utils::entity_roster::resolve_roster_candidates(&candidates, &roster);
            Ok(serde_json::json!({
                "cards": cards,
                "candidates": candidates,
                "rosterExists": roster_exists,
                "currentChapter": current_chapter
            }))
        })
        .await;
    match result {
        Ok(Ok(payload)) => (StatusCode::OK, Json(payload)).into_response(),
        Ok(Err(error)) => flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        Err(error) => flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

/// G7b/343 号：确认三选动作 → 写回 story/entity_roster.md。
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RosterConfirmBody {
    pub candidate: String,
    pub action: String,
    #[serde(default)]
    pub target_name: Option<String>,
    #[serde(default)]
    pub chapter: Option<i64>,
}

pub async fn post_roster_confirm(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path(book_id): axum::extract::Path<String>,
    Json(body): Json<RosterConfirmBody>,
) -> impl IntoResponse {
    if body.candidate.trim().is_empty()
        || !matches!(body.action.as_str(), "new-entity" | "alias" | "typo")
    {
        return flat_error(
            StatusCode::BAD_REQUEST,
            String::from("candidate and action (new-entity|alias|typo) are required"),
        );
    }
    let story_dir = runtime
        .state
        .project_root()
        .join("books")
        .join(&book_id)
        .join("story");
    let roster_path = story_dir.join("entity_roster.md");
    let roster = match tokio::fs::read_to_string(&roster_path).await {
        Ok(raw) => crate::utils::entity_roster::parse_entity_roster(&raw),
        Err(_) => Vec::new(),
    };
    let confirmation = crate::utils::entity_roster::RosterConfirmation {
        candidate: body.candidate.trim().to_string(),
        action: body.action.clone(),
        target_name: body.target_name.clone(),
        chapter: body.chapter,
    };
    let (roster, applied) =
        crate::utils::entity_roster::apply_roster_confirmation(&roster, &confirmation);
    if let Err(error) = tokio::fs::create_dir_all(&story_dir).await {
        return flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
    }
    let rendered = crate::utils::entity_roster::render_entity_roster(&roster);
    if let Err(error) =
        crate::utils::atomic_file_set::write_file_atomic(&roster_path, &rendered).await
    {
        return flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
    }
    let applied_value = serde_json::to_value(&applied).unwrap_or(json!(null));
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "applied": applied_value })),
    )
        .into_response()
}

/// G4/340 号：写法档案池列表（项目级 .inkos/style-profiles/）。
pub async fn list_style_profiles(State(runtime): State<BooksRuntime>) -> impl IntoResponse {
    let dir = runtime
        .state
        .project_root()
        .join(".inkos")
        .join("style-profiles");
    let _ = tokio::fs::create_dir_all(&dir).await;
    let mut profiles: Vec<Value> = Vec::new();
    if let Ok(mut entries) = tokio::fs::read_dir(&dir).await {
        loop {
            // 对齐 std `flatten()`：坏条目跳过而非终止遍历。
            let entry = match entries.next_entry().await {
                Ok(Some(entry)) => entry,
                Ok(None) => break,
                Err(_) => continue,
            };
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let Some(name) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            if let Ok(raw) = tokio::fs::read_to_string(&path).await {
                if let Ok(profile) = serde_json::from_str::<Value>(&raw) {
                    profiles.push(json!({ "name": name, "profile": profile }));
                }
            }
        }
    }
    (StatusCode::OK, Json(json!({ "profiles": profiles }))).into_response()
}

/// G4/340 号：保存写法档案（覆盖写，原子）。
///
/// 964 号：两种写入形态——`profile`（StyleProfile 全文，340 号原形态）或 `text`（参考
/// 文本，服务端 [`crate::agents::style_analyzer::analyze_style`] 算统计指纹落池；文风页
/// 「保存为写法档案」入口）。TS 同端点同判据同消息同次序：name 空或二者皆缺 → 400
/// `name and profile (or text) are required`；name 不规范 → 400 `invalid profile name`；
/// 文本形态 sourceName=档案名、语言=请求 language（"en"→en，其余→zh）缺省回项目语言。
/// 响应 `{ok, name, profile}`。此前 typed `Json` 提取器缺 profile 即 422（TS 400）、
/// 空名报 `name is required`（TS 合并消息）——一并对齐。
pub async fn save_style_profile(
    State(runtime): State<BooksRuntime>,
    req: axum::extract::Request,
) -> impl IntoResponse {
    // 参考文本可为整本样章——`Json` 提取器 2MB 默认上限会截断，改手工读（273 号同款）。
    let raw = match crate::server::read_body_capped(req, crate::server::BODY_CAP_LARGE_TEXT).await {
        Ok(raw) => raw,
        Err(status) => return flat_error(status, String::from("request body too large")),
    };
    let body: Value = serde_json::from_slice(&raw).unwrap_or_else(|_| json!({}));
    let name = body
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default()
        .to_string();
    let profile = body
        .get("profile")
        .filter(|value| value.is_object() || value.is_array());
    let text = body
        .get("text")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    if name.is_empty() || (profile.is_none() && text.is_empty()) {
        return flat_error(
            StatusCode::BAD_REQUEST,
            String::from("name and profile (or text) are required"),
        );
    }
    // 957 号：档案名直拼 `{name}.json` 落盘——`../../books/b1/book` 即覆写项目内任意
    // .json（secrets/inkos.json/他书 book.json），更深的 `../` 写出项目根。复用 201 号
    // 规范段判据（books/projects id 段同一真源；TS 同端点同判据同消息）。
    if !crate::utils::is_safe_book_id(&name) {
        return flat_error(
            StatusCode::BAD_REQUEST,
            String::from("invalid profile name"),
        );
    }
    let root = runtime.state.project_root();
    let saved = match profile {
        Some(profile) => profile.clone(),
        None => {
            use crate::utils::language::WritingLanguage;
            let language = match body.get("language") {
                None | Some(Value::Null) => {
                    match crate::server::agent_production::current_project_language(root).await {
                        crate::server::agent_production::StudioLang::En => WritingLanguage::En,
                        crate::server::agent_production::StudioLang::Zh => WritingLanguage::Zh,
                    }
                }
                Some(Value::String(language)) if language == "en" => WritingLanguage::En,
                Some(_) => WritingLanguage::Zh,
            };
            let fingerprint = crate::agents::style_analyzer::analyze_style(
                text,
                Some(&name),
                language,
                Some(&crate::utils::utc_time::utc_now_iso()),
            );
            serde_json::to_value(&fingerprint).unwrap_or(Value::Null)
        }
    };
    let dir = root.join(".inkos").join("style-profiles");
    let _ = tokio::fs::create_dir_all(&dir).await;
    let path = dir.join(format!("{name}.json"));
    match serde_json::to_string_pretty(&saved) {
        Ok(raw) => match crate::utils::atomic_file_set::write_file_atomic(&path, &raw).await {
            Ok(()) => (
                StatusCode::OK,
                Json(json!({ "ok": true, "name": name, "profile": saved })),
            )
                .into_response(),
            Err(error) => flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        },
        Err(error) => flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

/// G4/340 号：读书级写法绑定（缺文件 → binding: null）。
pub async fn get_style_binding(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path(book_id): axum::extract::Path<String>,
) -> impl IntoResponse {
    let path = runtime
        .state
        .project_root()
        .join("books")
        .join(&book_id)
        .join("story")
        .join("style_binding.json");
    match tokio::fs::read_to_string(&path).await {
        Ok(raw) => match serde_json::from_str::<Value>(&raw) {
            Ok(binding) => (StatusCode::OK, Json(json!({ "binding": binding }))).into_response(),
            Err(_) => (StatusCode::OK, Json(json!({ "binding": Value::Null }))).into_response(),
        },
        Err(_) => (StatusCode::OK, Json(json!({ "binding": Value::Null }))).into_response(),
    }
}

/// G4/340 号：保存书级写法绑定（校验档案存在；原子写）。
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveStyleBindingBody {
    pub profile_name: String,
    #[serde(default)]
    pub enabled_ids: Vec<String>,
    #[serde(default)]
    pub disabled_ids: Vec<String>,
    #[serde(default, rename = "maxGuidanceChars")]
    pub max_guidance_chars: Option<usize>,
}

pub async fn save_style_binding(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path(book_id): axum::extract::Path<String>,
    Json(body): Json<SaveStyleBindingBody>,
) -> impl IntoResponse {
    let profile_name = body.profile_name.trim().to_string();
    if profile_name.is_empty() {
        return flat_error(
            StatusCode::BAD_REQUEST,
            String::from("profileName is required"),
        );
    }
    // 957 号：档案名直拼存在性探针路径——穿越名=盘外文件存在性预言机（200/404 区分），
    // 且名字落盘进 style_binding.json 由 composer 读面二次拼路径（存储型穿越）。存在性
    // 探针之前先过规范段判据（与保存端点同判据同消息——合法档案名必然可绑定）。
    if !crate::utils::is_safe_book_id(&profile_name) {
        return flat_error(
            StatusCode::BAD_REQUEST,
            String::from("invalid profile name"),
        );
    }
    let profile_path = runtime
        .state
        .project_root()
        .join(".inkos")
        .join("style-profiles")
        .join(format!("{profile_name}.json"));
    if !profile_path.exists() {
        return flat_error(StatusCode::NOT_FOUND, String::from("profile not found"));
    }
    let mut binding = json!({ "profileName": profile_name });
    if !body.enabled_ids.is_empty() {
        binding["enabledIds"] = json!(body.enabled_ids);
    }
    if !body.disabled_ids.is_empty() {
        binding["disabledIds"] = json!(body.disabled_ids);
    }
    if let Some(max) = body.max_guidance_chars {
        binding["maxGuidanceChars"] = json!(max);
    }
    let story_dir = runtime
        .state
        .project_root()
        .join("books")
        .join(&book_id)
        .join("story");
    if let Err(error) = tokio::fs::create_dir_all(&story_dir).await {
        return flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
    }
    let path = story_dir.join("style_binding.json");
    let raw = serde_json::to_string_pretty(&binding).unwrap_or_default();
    match crate::utils::atomic_file_set::write_file_atomic(&path, &raw).await {
        Ok(()) => (
            StatusCode::OK,
            Json(json!({ "ok": true, "binding": binding })),
        )
            .into_response(),
        Err(error) => flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

/// R3/361 号：质量趋势（review_metrics 沉淀 + 承诺紧迫度汇总）。
pub async fn get_quality_trend(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path(book_id): axum::extract::Path<String>,
) -> impl IntoResponse {
    let book_dir = runtime.state.project_root().join("books").join(&book_id);
    let db_path = book_dir.join("story").join("memory.db");
    if !db_path.exists() {
        // R119/1821 号（F7b）：808 号遗留不对称清偿——无 memory.db（2.0 原生书）
        // 不再返回死空壳，镜像 TS 正典派生分支：已审章=索引行带 observations 键
        // （issue 观察数=warning；overallScore/verdict 在 2.0 审改协议不存在，
        // scoredChapters/averageScore 诚实为空）；urgency 走正典 state hooks.json
        // （R119 结构化 expectedPayoffChapter 优先）+ 台账第 15 列补齐，延后族/
        // 终态排除与 db 分支同集。
        // R119/1821 号（F7b）：正典派生分支同样消费 target_chapters（分支内自取，
        // 不动 db 分支的定义顺序）。
        let target_chapters = runtime
            .state
            .load_book_config(&book_id)
            .await
            .ok()
            .map(|book| i64::from(book.target_chapters));
        let index_path = book_dir.join("chapters").join("index.json");
        let hooks_json_path = book_dir.join("story").join("state").join("hooks.json");
        if !index_path.exists() && !hooks_json_path.exists() {
            return (
                StatusCode::OK,
                Json(json!({
                    "trend": { "points": [], "scoredChapters": 0, "failingChapters": [] },
                    "urgency": [],
                    "currentChapter": 0
                })),
            )
                .into_response();
        }
        let index_raw = tokio::fs::read_to_string(&index_path)
            .await
            .unwrap_or_default();
        let hooks_raw = tokio::fs::read_to_string(&hooks_json_path).await.ok();
        let hooks_markdown =
            tokio::fs::read_to_string(book_dir.join("story").join("pending_hooks.md"))
                .await
                .unwrap_or_default();
        let result = tokio::task::spawn_blocking(
            move || -> Result<serde_json::Value, crate::EngineError> {
                // trend：索引行 observations 非空=已审章（reviewChapter 写入观察；
                // import 种子/无观察=未审，TS 侧 `!== undefined` 在 2.0 写链下同语义）。
                let mut rows: Vec<crate::utils::quality_trend::ReviewMetricRow> = Vec::new();
                if !index_raw.is_empty() {
                    let index: Vec<crate::models::chapter::ChapterMeta> =
                        serde_json::from_str(&index_raw).unwrap_or_default();
                    for chapter in &index {
                        if chapter.observations.is_empty() {
                            continue;
                        }
                        let issues = chapter
                            .observations
                            .iter()
                            .filter(|observation| {
                                matches!(
                                    observation.assessment,
                                    Some(crate::models::observation::ObservationAssessment::Issue)
                                )
                            })
                            .count();
                        rows.push(crate::utils::quality_trend::ReviewMetricRow {
                            chapter: i64::from(chapter.number),
                            overall_score: None,
                            passed: issues == 0,
                            critical_count: 0,
                            warning_count: i64::try_from(issues).unwrap_or(0),
                            info_count: 0,
                            recorded_at: chapter.updated_at.clone(),
                        });
                    }
                    rows.sort_by_key(|row| row.chapter);
                }
                let trend = crate::utils::quality_trend::build_quality_trend(&rows);
                // TS 808 正典分支锚：currentChapter = 已审行末章 + 1（无已审行 = 1，
                // 无 summaries 兜底——镜像保持逐字同语义，防双腿 currentChapter 分叉）。
                let current_chapter = rows.last().map(|row| row.chapter + 1).unwrap_or(1);
                // urgency：正典 state hooks.json（结构化 expectedPayoffChapter 优先）
                // + 台账第 15 列补齐；延后族/终态排除与 db 分支同集。
                let parsed_md_hooks =
                    crate::utils::story_markdown::parse_pending_hooks_markdown(&hooks_markdown);
                let mut payoff_chapter_by_id: std::collections::HashMap<String, u32> =
                    std::collections::HashMap::new();
                for hook in &parsed_md_hooks {
                    if let Some(ch) = hook.expected_payoff_chapter.filter(|&c| c >= 1) {
                        payoff_chapter_by_id.insert(hook.hook_id.clone(), ch);
                    }
                }
                let state_hooks: crate::models::runtime_state::HooksState =
                    serde_json::from_str(hooks_raw.as_deref().unwrap_or_default())
                        .unwrap_or_default();
                let mut urgency: Vec<crate::utils::promise_ledger::PromiseUrgency> = state_hooks
                    .hooks
                    .iter()
                    // 1823 号：终态+延后族排除单源（is_urgency_excluded_status）——db 分支
                    // 同判（1821 号前此处与 db 分支各自内联词表，db 分支漂移出「延后族
                    // 未排除」缺陷）。
                    .filter(|hook| {
                        !crate::utils::promise_ledger::is_urgency_excluded_status(
                            crate::utils::hook_lifecycle::hook_status_text(hook),
                        )
                    })
                    .map(|hook| crate::utils::promise_ledger::PromiseHookInput {
                        hook_id: hook.hook_id.clone(),
                        start_chapter: i64::from(hook.start_chapter),
                        status: crate::utils::hook_lifecycle::hook_status_text(hook).to_string(),
                        last_advanced_chapter: i64::from(hook.last_advanced_chapter),
                        expected_payoff: hook.expected_payoff.clone(),
                        expected_payoff_chapter: hook
                            .expected_payoff_chapter
                            .filter(|&c| c >= 1)
                            .or_else(|| payoff_chapter_by_id.get(&hook.hook_id).copied()),
                        notes: hook.notes.clone(),
                        core_hook: false,
                        kind: None,
                    })
                    .map(|input| {
                        crate::utils::promise_ledger::resolve_promise_urgency(
                            &input,
                            current_chapter,
                            target_chapters,
                        )
                    })
                    .collect();
                urgency.sort_by(|a, b| {
                    b.urgency
                        .cmp(&a.urgency)
                        .then_with(|| a.hook_id.cmp(&b.hook_id))
                });
                Ok(serde_json::json!({
                    "trend": trend,
                    "urgency": urgency,
                    "currentChapter": current_chapter
                }))
            },
        )
        .await;
        return match result {
            Ok(Ok(payload)) => (StatusCode::OK, Json(payload)).into_response(),
            Ok(Err(error)) => flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
            Err(error) => flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        };
    }
    // 764 号：load_book_config 与 db 结果无依赖，先 await；db 查询+纯投影
    // 整体移入 spawn_blocking（metrics/hooks 全量读为 runtime 线程最大阻塞面）。
    let target_chapters = runtime
        .state
        .load_book_config(&book_id)
        .await
        .ok()
        .map(|book| i64::from(book.target_chapters));
    let result = tokio::task::spawn_blocking({
        let book_dir = book_dir.clone();
        move || -> Result<serde_json::Value, crate::EngineError> {
            let db = crate::state::memory_db::MemoryDb::open(&book_dir)?;
            let metrics = db.list_review_metrics()?;
            let rows: Vec<crate::utils::quality_trend::ReviewMetricRow> = metrics
                .iter()
                .map(|metric| crate::utils::quality_trend::ReviewMetricRow {
                    chapter: metric.chapter,
                    overall_score: metric.overall_score,
                    passed: metric.passed,
                    critical_count: metric.critical_count,
                    warning_count: metric.warning_count,
                    info_count: metric.info_count,
                    recorded_at: String::new(),
                })
                .collect();
            let trend = crate::utils::quality_trend::build_quality_trend(&rows);
            let hooks = db.get_all_hooks()?;
            // R119/1821 号（F7）：sqlite 8 列不落结构化章号——从 pending_hooks.md 台账
            // 第 15 列补齐（与 promises 路由 801 号 kind 同源策略同款）。
            let hooks_markdown =
                std::fs::read_to_string(book_dir.join("story").join("pending_hooks.md"))
                    .unwrap_or_default();
            let mut payoff_chapter_by_id: std::collections::HashMap<String, u32> =
                std::collections::HashMap::new();
            for hook in crate::utils::story_markdown::parse_pending_hooks_markdown(&hooks_markdown)
            {
                if let Some(ch) = hook.expected_payoff_chapter.filter(|&c| c >= 1) {
                    payoff_chapter_by_id.insert(hook.hook_id.clone(), ch);
                }
            }
            let current_chapter = metrics
                .iter()
                .map(|metric| metric.chapter)
                .max()
                .map(|last| last + 1)
                .unwrap_or(1);
            let mut urgency: Vec<crate::utils::promise_ledger::PromiseUrgency> = hooks
                .iter()
                .filter(|hook| {
                    // 805/808 号：终态排除含 superseded 组（已撤回前提不再是未来承诺）；
                    // F6/1821 号：延后族排除——延后是显式写作决策，预计章已过不构成紧迫债
                    // 置顶（与 timeline F6、hook_health 告警豁免同语义）。
                    // 1823 号（残渣清偿）：1821 号 M12 变异「延后族排除摘除」在此分支
                    // 未复原、且该分支漏扩延后族——携 memory.db 的存量书 deferred 钩
                    // 闯入紧迫度排序（TS 腿单点 regex 与 Rust 正典分支均 22 词，唯此
                    // 分支 9 词）。两分支现同走 is_urgency_excluded_status 单源，见
                    // quality_trend_db_branch_excludes_deferred_and_fills_md_column 测试。
                    !crate::utils::promise_ledger::is_urgency_excluded_status(&hook.status)
                })
                .map(|hook| {
                    crate::utils::promise_ledger::PromiseHookInput {
                        hook_id: hook.hook_id.clone(),
                        start_chapter: hook.start_chapter,
                        status: hook.status.clone(),
                        last_advanced_chapter: hook.last_advanced_chapter,
                        expected_payoff: hook.expected_payoff.clone(),
                        expected_payoff_chapter: payoff_chapter_by_id.get(&hook.hook_id).copied(),
                        notes: hook.notes.clone(),
                        core_hook: false,
                        // 紧迫度投影无 kind 字段（R23/396 号仅 timeline 透传）。
                        kind: None,
                    }
                })
                .map(|input| {
                    crate::utils::promise_ledger::resolve_promise_urgency(
                        &input,
                        current_chapter,
                        target_chapters,
                    )
                })
                .collect();
            urgency.sort_by(|a, b| {
                b.urgency
                    .cmp(&a.urgency)
                    .then_with(|| a.hook_id.cmp(&b.hook_id))
            });
            Ok(serde_json::json!({
                "trend": trend,
                "urgency": urgency,
                "currentChapter": current_chapter
            }))
        }
    })
    .await;
    match result {
        Ok(Ok(payload)) => (StatusCode::OK, Json(payload)).into_response(),
        Ok(Err(error)) => flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        Err(error) => flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

/// R2/359 号：张力曲线（读 chapter_summaries.md 真相源；缺分章自动跳过，曲线是展示层）。
pub async fn get_tension_curve(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path(book_id): axum::extract::Path<String>,
) -> impl IntoResponse {
    let book_dir = runtime.state.project_root().join("books").join(&book_id);
    let summaries_path = book_dir.join("story").join("chapter_summaries.md");
    if !summaries_path.exists() {
        return (
            StatusCode::OK,
            Json(json!({
                "curve": { "points": [], "scoredChapters": 0, "unscoredChapters": 0 },
                "warnings": []
            })),
        )
            .into_response();
    }
    let read = tokio::fs::read_to_string(&summaries_path)
        .await
        .map_err(crate::EngineError::Io);
    let result = (|| {
        let markdown = read?;
        let summaries = crate::utils::story_markdown::parse_chapter_summaries_markdown(&markdown);
        let rows: Vec<crate::utils::tension_curve::TensionRow> = summaries
            .iter()
            .map(|row| crate::utils::tension_curve::TensionRow {
                chapter: row.chapter,
                conflict_level: row.conflict_level,
                reveal_level: row.reveal_level,
            })
            .collect();
        let (curve, warnings) = crate::utils::tension_curve::analyze_tension_curve(
            &rows,
            crate::utils::tension_curve::TensionLanguage::Zh,
            &crate::utils::tension_curve::TENSION_WARNING_DEFAULTS,
        );
        Ok::<_, crate::EngineError>(serde_json::json!({
            "curve": curve,
            "warnings": warnings
        }))
    })();
    match result {
        Ok(payload) => (StatusCode::OK, Json(payload)).into_response(),
        Err(error) => flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

/// G10/338 号：承诺账本运营投影（时间线 + 节奏债 + 连续弱钩）。
pub async fn get_promises(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path(book_id): axum::extract::Path<String>,
) -> impl IntoResponse {
    let book_dir = runtime.state.project_root().join("books").join(&book_id);
    let db_path = book_dir.join("story").join("memory.db");
    let state_hooks_path = book_dir.join("story").join("state").join("hooks.json");
    let state_summaries_path = book_dir
        .join("story")
        .join("state")
        .join("chapter_summaries.json");
    let has_db = db_path.exists();
    let has_state_hooks = state_hooks_path.exists();
    if !has_db && !has_state_hooks {
        return (
            StatusCode::OK,
            Json(json!({
                "timeline": [],
                "pacingDebts": [],
                "weakRuns": { "runs": [], "longestRun": 0 },
                "currentChapter": 0
            })),
        )
            .into_response();
    }
    // 763 号：台账读取不依赖 db 结果，提到同步闭包前异步读（缺文件降级语义不变）。
    // R119/1819 号：同步读取 story/state/hooks.json 以获取结构化 expectedPayoffChapter
    // （sqlite memory.db 8 列不落此字段），且在无 memory.db 时可从正典 state JSON 直接派生。
    let hooks_markdown = tokio::fs::read_to_string(book_dir.join("story").join("pending_hooks.md"))
        .await
        .unwrap_or_default();
    let state_hooks_raw = tokio::fs::read_to_string(&state_hooks_path).await.ok();
    let state_summaries_raw = if !has_db {
        tokio::fs::read_to_string(&state_summaries_path).await.ok()
    } else {
        None
    };
    let result =
        tokio::task::spawn_blocking(move || -> Result<serde_json::Value, crate::EngineError> {
            let parsed_md_hooks =
                crate::utils::story_markdown::parse_pending_hooks_markdown(&hooks_markdown);
            // R23/396 号：sqlite 投影不落 kind（358 号真相源单点），分类从
            // pending_hooks.md 台账第 14 列补齐——缺文件/缺列优雅降级为无 kind。
            let mut kind_by_id: std::collections::HashMap<
                String,
                crate::models::runtime_state::HookKind,
            > = std::collections::HashMap::new();
            let mut payoff_chapter_by_id: std::collections::HashMap<String, u32> =
                std::collections::HashMap::new();
            for hook in &parsed_md_hooks {
                if let Some(kind) = hook.kind {
                    kind_by_id.insert(hook.hook_id.clone(), kind);
                }
                if let Some(ch) = hook.expected_payoff_chapter.filter(|&c| c >= 1) {
                    payoff_chapter_by_id.insert(hook.hook_id.clone(), ch);
                }
            }
            let parsed_state_hooks: Option<crate::models::runtime_state::HooksState> =
                state_hooks_raw
                    .as_deref()
                    .and_then(|raw| serde_json::from_str(raw).ok());
            if let Some(state_hooks) = &parsed_state_hooks {
                // 正典 state JSON 中的 expectedPayoffChapter 与 kind 优先于 markdown 镜像
                // （后写覆盖：同 id 同时有 JSON 键与台账第 15 列/第 14 列时以正典 JSON 为准
                // ——TS promises 路由 `jsonPayoffChapter ?? payoffChapterById` 同语义）。
                // 1823 号（残渣清偿）：1819 号 M4 变异「摘除结构化章号透传」未复原随
                // bbdd084c 入库——db 分支的书（携 memory.db）结构化章号/kind 只剩
                // markdown 镜像一源，正典 JSON 键静默失效（duel 夹具书无 memory.db
                // 走不到本分支，故两轮验收未咬）。恢复 JSON 优先写入，见
                // promises_db_branch_json_priority_over_mirror 咬合测试。
                for hook in &state_hooks.hooks {
                    if let Some(chapter) = hook.expected_payoff_chapter.filter(|&c| c >= 1) {
                        payoff_chapter_by_id.insert(hook.hook_id.clone(), chapter);
                    }
                    if let Some(kind) = hook.kind {
                        kind_by_id.insert(hook.hook_id.clone(), kind);
                    }
                }
            }

            let (hook_inputs, weak_rows, current_chapter) = if has_db {
                let db = crate::state::memory_db::MemoryDb::open(&book_dir)?;
                let hooks = db.get_all_hooks()?;
                let summaries = db.get_summaries(1, 100_000)?;
                let hook_inputs: Vec<crate::utils::promise_ledger::PromiseHookInput> = hooks
                    .iter()
                    .map(|hook| crate::utils::promise_ledger::PromiseHookInput {
                        hook_id: hook.hook_id.clone(),
                        start_chapter: hook.start_chapter,
                        status: hook.status.clone(),
                        last_advanced_chapter: hook.last_advanced_chapter,
                        expected_payoff: hook.expected_payoff.clone(),
                        expected_payoff_chapter: payoff_chapter_by_id.get(&hook.hook_id).copied(),
                        notes: hook.notes.clone(),
                        core_hook: false,
                        kind: kind_by_id.get(&hook.hook_id).copied(),
                    })
                    .collect();
                let current_chapter = summaries
                    .iter()
                    .map(|summary| summary.chapter)
                    .max()
                    .map(|last| last + 1)
                    .unwrap_or(1);
                let weak_rows: Vec<crate::utils::promise_ledger::WeakHookSummaryRow> = summaries
                    .iter()
                    .map(|summary| crate::utils::promise_ledger::WeakHookSummaryRow {
                        chapter: summary.chapter,
                        hook_activity: summary.hook_activity.clone(),
                    })
                    .collect();
                (hook_inputs, weak_rows, current_chapter)
            } else {
                let state_hooks = parsed_state_hooks.unwrap_or_default();
                let hook_inputs: Vec<crate::utils::promise_ledger::PromiseHookInput> = state_hooks
                    .hooks
                    .iter()
                    .map(|hook| crate::utils::promise_ledger::PromiseHookInput {
                        hook_id: hook.hook_id.clone(),
                        start_chapter: i64::from(hook.start_chapter),
                        status: crate::utils::hook_lifecycle::hook_status_text(hook).to_string(),
                        last_advanced_chapter: i64::from(hook.last_advanced_chapter),
                        expected_payoff: hook.expected_payoff.clone(),
                        expected_payoff_chapter: hook
                            .expected_payoff_chapter
                            .filter(|&c| c >= 1)
                            .or_else(|| payoff_chapter_by_id.get(&hook.hook_id).copied()),
                        notes: hook.notes.clone(),
                        core_hook: hook.core_hook.unwrap_or(false),
                        kind: hook.kind.or_else(|| kind_by_id.get(&hook.hook_id).copied()),
                    })
                    .collect();
                let state_summaries: crate::models::runtime_state::ChapterSummariesState =
                    state_summaries_raw
                        .as_deref()
                        .and_then(|raw| serde_json::from_str(raw).ok())
                        .unwrap_or_default();
                let weak_rows: Vec<crate::utils::promise_ledger::WeakHookSummaryRow> =
                    state_summaries
                        .rows
                        .iter()
                        .map(|summary| crate::utils::promise_ledger::WeakHookSummaryRow {
                            chapter: i64::from(summary.chapter),
                            hook_activity: summary.hook_activity.clone(),
                        })
                        .collect();
                let current_chapter = weak_rows.last().map(|last| last.chapter + 1).unwrap_or(1);
                (hook_inputs, weak_rows, current_chapter)
            };
            let timeline =
                crate::utils::promise_ledger::build_promise_timeline(&hook_inputs, current_chapter);
            let pacing_debts = crate::utils::promise_ledger::detect_pacing_debts(
                &hook_inputs,
                current_chapter,
                None,
            );
            let weak_runs = crate::utils::promise_ledger::detect_weak_hook_runs(&weak_rows, None);
            Ok(serde_json::json!({
                "timeline": timeline,
                "pacingDebts": pacing_debts,
                "weakRuns": weak_runs,
                "currentChapter": current_chapter
            }))
        })
        .await;
    match result {
        Ok(Ok(payload)) => (StatusCode::OK, Json(payload)).into_response(),
        Ok(Err(error)) => flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        Err(error) => flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

/// R26/403 号：调用级运行遥测（进程内环形缓冲纯读投影；只记元数据，
/// 不含 prompt/正文/错误原文）。?limit=N 取最近 N 条，缺省全量（上限 200）。
pub async fn get_run_log(
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> impl IntoResponse {
    let limit = params
        .get("limit")
        .and_then(|value| value.parse::<i64>().ok());
    let snapshot = {
        match crate::utils::run_log::global_run_log().lock() {
            Ok(buffer) => buffer.snapshot(),
            Err(_) => crate::utils::run_log::RunLogSnapshot {
                entries: Vec::new(),
                total_appended: 0,
            },
        }
    };
    let projection = crate::utils::run_log::project_run_log(&snapshot, limit);
    match serde_json::to_value(&projection) {
        Ok(value) => (StatusCode::OK, Json(value)).into_response(),
        Err(error) => flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

/// G3/337 号：质量债务清单（?status=open|deferred|resolved 过滤；缺省全量）。
pub async fn get_quality_debts(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path(book_id): axum::extract::Path<String>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> impl IntoResponse {
    let book_dir = runtime.state.project_root().join("books").join(&book_id);
    let db_path = book_dir.join("story").join("memory.db");
    if !db_path.exists() {
        return (StatusCode::OK, Json(json!({ "debts": [] }))).into_response();
    }
    // 764 号：sqlite open+查询移出 runtime 线程。
    let status_filter = params.get("status").map(String::as_str).map(str::to_string);
    let result = tokio::task::spawn_blocking({
        let book_dir = book_dir.clone();
        move || {
            crate::state::memory_db::MemoryDb::open(&book_dir)
                .and_then(|db| db.list_debts(None, status_filter.as_deref()))
        }
    })
    .await;
    match result {
        Ok(Ok(debts)) => {
            let value = serde_json::to_value(&debts).unwrap_or(json!([]));
            (StatusCode::OK, Json(json!({ "debts": value }))).into_response()
        }
        Ok(Err(error)) => flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        Err(error) => flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

/// DOCTOR `/models` 快探腿（1576 号从 handler 内联抽出为可测单元——1575 谓词
/// 化的行为级验证补齐）。谓词钉实际请求目标：回环端点旁路直连、远端端点保留
/// 代理（`loopback_proxy` 17 案表测覆盖判定面，活体测试覆盖两臂行为）。
pub async fn doctor_models_probe(base: &str, api_key: &str) -> bool {
    let url = format!("{base}/models");
    let client =
        crate::utils::loopback_proxy::no_proxy_if_loopback(reqwest::Client::builder(), base)
            .build()
            .unwrap_or_default();
    let mut request = client.get(&url);
    if !api_key.is_empty() {
        request = request.bearer_auth(api_key);
    }
    request
        .send()
        .await
        .map(|response| response.status().is_success())
        .unwrap_or(false)
}

pub async fn get_doctor(State(runtime): State<BooksRuntime>) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let global_env = std::env::var("HOME")
        .map(|home| std::path::PathBuf::from(home).join(".inkos").join(".env"))
        .unwrap_or_default();

    let mut checks = json!({
        // 配置文件状态契约：判据 = 存在且可解析为 JSON 对象——读面对损坏的
        // 配置降级为「未配置」，诊断面若只看「文件存在」，损坏的 inkos.json 仍
        // 显示为通过。
        "inkosJson": crate::server::project_config_routes::inkos_json_healthy(root),
        "projectEnv": root.join(".env").is_file(),
        "globalEnv": global_env.is_file(),
        "booksDir": root.join("books").is_dir(),
        "llmConnected": false,
        "bookCount": 0,
    });
    let books = runtime.state.list_books().await;
    checks["bookCount"] = json!(books.len());
    // G1/349 号：检索层健康——embedding 配置存在 → semantic 能力，否则 FTS5 降级。
    let embedding_configured = tokio::fs::read_to_string(root.join("inkos.json"))
        .await
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|config| {
            config
                .get("llm")
                .and_then(|llm| llm.get("embedding").map(|e| e.is_object()))
        })
        .unwrap_or(false);
    checks["retrieval"] = json!({
        "mode": if embedding_configured { "semantic" } else { "fts5-fallback" },
        "embeddingConfigured": embedding_configured,
        // R12/381 号：向量引擎标注——rusqlite 未启用 load_extension feature，
        // 探测恒不可用 → memory-cosine（380 号决策表安全回退路径）。
        "vectorEngine": "memory-cosine",
        "vecExtensionAvailable": false,
    });
    // 195 号：书籍级写作阻塞预警——最新章 state-degraded 会让下一章 write-next
    // 直接报错（PendingStateRepair），此前 doctor 不预警，用户只能等写作失败
    // 才知道。detail 文案由客户端按 kind/chapter 组装（双语），服务端只出结构。
    let mut book_issues: Vec<serde_json::Value> = Vec::new();
    for book_id in &books {
        let Ok(index) = runtime.state.load_chapter_index(book_id).await else {
            continue;
        };
        let Some(latest) = index.iter().max_by_key(|meta| meta.number) else {
            continue;
        };
        if latest.status == crate::models::chapter::ChapterStatus::StateDegraded {
            let title = runtime
                .state
                .load_book_config(book_id)
                .await
                .map(|book| book.title)
                .unwrap_or_else(|_| book_id.clone());
            book_issues.push(json!({
                "bookId": book_id,
                "title": title,
                "kind": "state-degraded",
                "chapter": latest.number,
            }));
        }
    }
    checks["bookIssues"] = json!(book_issues);
    // LLM 连通探测（99 号对齐 TS probeServiceCapabilities 主干）：models
    // GET → 不可达时 chat 深链（preferred stream → 空/失败回退非 stream），
    // 9 秒总预算（DOCTOR_LLM_PROBE_BUDGET_MS；慢/限流上游按未连接上报）。
    let probe = tokio::time::timeout(Duration::from_secs(9), async {
        let endpoint = runtime.effective_router().await.resolve("radar");
        let base = endpoint.base_url.trim_end_matches('/').to_string();
        // 1575：谓词钉实际请求目标——原无条件 no_proxy 对远端端点过度旁路
        // （强制代理环境下 models 腿恒败、深链兜底前的语义漂移），与 probe.rs
        // 正式探测路径对齐：回环旁路、远端保留代理。
        if doctor_models_probe(&base, &endpoint.api_key).await {
            return true;
        }
        // 深链回退：候选 = 端点模型；计划 = llm.apiFormat × llm.stream 的
        // preferred 分支（TS buildProbePlans——106 号起含 responses 维度）。
        let llm_config = crate::server::project_config_routes::load_raw_config(root)
            .await
            .and_then(|config| config.get("llm").cloned());
        let preferred_stream = llm_config
            .as_ref()
            .and_then(|llm| llm.get("stream").and_then(serde_json::Value::as_bool));
        let preferred_api_format = llm_config.as_ref().and_then(|llm| {
            llm.get("apiFormat")
                .and_then(serde_json::Value::as_str)
                .and_then(|value| match value {
                    "responses" => Some(crate::llm::providers::TransportApiFormat::Responses),
                    "chat" => Some(crate::llm::providers::TransportApiFormat::Chat),
                    _ => None,
                })
        });
        for (plan_api_format, stream) in
            crate::server::service_routes::build_probe_plans(preferred_api_format, preferred_stream)
        {
            if crate::server::service_routes::minimal_chat_probe(
                &base,
                &endpoint.api_key,
                &endpoint.model,
                stream,
                plan_api_format,
            )
            .await
            .is_ok()
            {
                return true;
            }
        }
        false
    })
    .await;
    if let Ok(true) = probe {
        checks["llmConnected"] = json!(true);
    }
    (StatusCode::OK, Json(checks)).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::agent_router::{AgentRouter, LlmEndpointConfig};
    use crate::pipeline::merged_audit::RevisionGate;
    use crate::server::books_routes::BooksRuntime;
    use crate::server::sse::BroadcastHub;
    use crate::state::manager::StateManager;
    use axum::routing::get;
    use std::sync::Arc;
    use tower::util::ServiceExt;

    fn runtime_for(root: &std::path::Path) -> BooksRuntime {
        BooksRuntime {
            hub: Arc::new(BroadcastHub::new()),
            state: Arc::new(StateManager::new(root)),
            router: Arc::new(AgentRouter::new(
                LlmEndpointConfig {
                    context_window_tokens: 128_000,
                    base_url: "http://127.0.0.1:9".into(),
                    api_key: "k".into(),
                    model: "m".into(),
                    max_tokens: 1024,
                    extra_headers: Default::default(),
                },
                Default::default(),
            )),
            builtin_genres_dir: root.to_path_buf(),
            revision_gate: RevisionGate::default(),
        }
    }

    fn book_fixture(root: &std::path::Path, index_json: &str) {
        let book = root.join("books").join("b1");
        std::fs::create_dir_all(book.join("chapters")).unwrap();
        std::fs::write(
            book.join("book.json"),
            r#"{"id":"b1","title":"测试书","platform":"other","genre":"other","status":"active","targetChapters":10,"chapterWordCount":3000,"language":"zh","createdAt":"","updatedAt":""}"#,
        )
        .unwrap();
        std::fs::write(book.join("chapters").join("index.json"), index_json).unwrap();
    }

    /// 195 号：最新章 state-degraded → doctor 预警将阻塞下一章写作。
    #[tokio::test]
    async fn doctor_flags_state_degraded_latest_chapter() {
        let dir = tempfile::tempdir().unwrap();
        book_fixture(
            dir.path(),
            r#"[
                {"number":1,"title":"风起","status":"approved","wordCount":100,"createdAt":"","updatedAt":""},
                {"number":2,"title":"云涌","status":"state-degraded","wordCount":90,"createdAt":"","updatedAt":""}
            ]"#,
        );
        let app = axum::Router::new()
            .route("/api/v1/doctor", get(get_doctor))
            .with_state(runtime_for(dir.path()));
        let response = app
            .oneshot(
                axum::http::Request::builder()
                    .method("GET")
                    .uri("/api/v1/doctor")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        let issues = parsed["bookIssues"].as_array().unwrap();
        assert_eq!(issues.len(), 1);
        assert_eq!(issues[0]["bookId"], "b1");
        assert_eq!(issues[0]["kind"], "state-degraded");
        assert_eq!(issues[0]["chapter"], 2);
        assert_eq!(issues[0]["title"], "测试书");
    }

    #[tokio::test]
    async fn doctor_reports_no_issues_for_healthy_books() {
        let dir = tempfile::tempdir().unwrap();
        book_fixture(
            dir.path(),
            r#"[
                {"number":1,"title":"风起","status":"ready-for-review","wordCount":100,"createdAt":"","updatedAt":""}
            ]"#,
        );
        let app = axum::Router::new()
            .route("/api/v1/doctor", get(get_doctor))
            .with_state(runtime_for(dir.path()));
        let response = app
            .oneshot(
                axum::http::Request::builder()
                    .method("GET")
                    .uri("/api/v1/doctor")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(parsed["bookIssues"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn cron_to_ms_matches_scheduler_semantics() {
        assert_eq!(cron_to_ms("*/15 * * * *"), 15 * 60 * 1000);
        assert_eq!(cron_to_ms("*/30 * * * *"), 30 * 60 * 1000);
        assert_eq!(cron_to_ms("0 */6 * * *"), 6 * 60 * 60 * 1000);
        assert_eq!(cron_to_ms("0 3 * * *"), 24 * 60 * 60 * 1000);
        assert_eq!(cron_to_ms("bad"), 24 * 60 * 60 * 1000);
    }

    #[test]
    fn today_key_is_utc_date_shape() {
        let key = today_key();
        assert_eq!(key.len(), 10);
        assert_eq!(key.as_bytes()[4], b'-');
        assert_eq!(key.as_bytes()[7], b'-');
    }

    #[test]
    fn daemon_config_defaults_and_overrides() {
        let defaults = DaemonConfig::from_raw(None);
        assert_eq!(defaults.radar_cron, "0 */6 * * *");
        assert_eq!(defaults.write_cron, "*/15 * * * *");
        assert_eq!(defaults.max_concurrent_books, 3);
        assert_eq!(defaults.chapters_per_cycle, 1);
        assert_eq!(defaults.max_chapters_per_day, 50);

        let raw: Value = serde_json::from_str(
            r#"{ "daemon": { "schedule": { "writeCron": "*/5 * * * *" }, "maxChaptersPerDay": 10 } }"#,
        )
        .unwrap();
        let config = DaemonConfig::from_raw(Some(raw));
        assert_eq!(config.write_cron, "*/5 * * * *");
        assert_eq!(config.radar_cron, "0 */6 * * *");
        assert_eq!(config.max_chapters_per_day, 10);

        // 540 号：qualityGates 嵌 daemon 节生效；顶层键（历史误读位）被忽略。
        let raw: Value = serde_json::from_str(
            r#"{ "qualityGates": { "maxAuditRetries": 9 }, "daemon": { "qualityGates": { "maxAuditRetries": 5, "retryTemperatureStep": 0.2 } } }"#,
        )
        .unwrap();
        let config = DaemonConfig::from_raw(Some(raw));
        assert_eq!(config.quality_gates.max_audit_retries, 5);
        assert!((config.quality_gates.retry_temperature_step - 0.2).abs() < 1e-9);
        assert_eq!(config.quality_gates.pause_after_consecutive_failures, 3);
    }

    /// 540 号判定链夹具：仅保证 `books/<id>/story` 目录存在（MemoryDb 落库位）。
    fn verdict_book_dir(root: &std::path::Path, book_id: &str) {
        std::fs::create_dir_all(root.join("books").join(book_id).join("story")).unwrap();
    }

    /// 540 号：重试窗口内（failures ≤ maxAuditRetries）不判定不记债不暂停。
    #[tokio::test]
    async fn audit_failure_within_retry_window_stays_unpaused() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = runtime_for(dir.path());
        let config = DaemonConfig::default();
        let continues = handle_audit_failure(&runtime, &config, "vr-retry", 1, &[], None).await;
        assert!(!continues);
        let state = write_cycle_state()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        assert_eq!(state.consecutive_failures.get("vr-retry"), Some(&1));
        assert!(!state.paused_books.contains("vr-retry"));
    }

    /// 540 号：出窗第 3 次失败（默认 gates 2/3）→ replan-required——
    /// 记 open 债 + 暂停 + debtId/followUpNote 形状对齐 TS。
    #[tokio::test]
    async fn audit_failure_replan_required_records_open_debt_and_pauses() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        verdict_book_dir(root, "vr-replan");
        let runtime = runtime_for(root);
        let config = DaemonConfig::default();
        // 预置 2 次失败 → 本轮第 3 次（默认 maxAuditRetries=2 出窗）：
        // consecutive_debts=2，2+1>=3 → replan-required。
        write_cycle_state()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .consecutive_failures
            .insert("vr-replan".to_string(), 2);
        let continues = handle_audit_failure(
            &runtime,
            &config,
            "vr-replan",
            3,
            &["pacing".to_string()],
            None,
        )
        .await;
        assert!(!continues);
        assert!(write_cycle_state()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .paused_books
            .contains("vr-replan"));

        let db =
            crate::state::memory_db::MemoryDb::open(root.join("books").join("vr-replan")).unwrap();
        let debts = db.list_debts(None, None).unwrap();
        assert_eq!(debts.len(), 1);
        assert_eq!(debts[0].status, "open");
        assert_eq!(debts[0].severity, "critical");
        assert_eq!(debts[0].chapter, 3);
        assert_eq!(debts[0].issue_category, "pacing");
        assert_eq!(
            debts[0].follow_up_note,
            "verdict=replan-required; categories=pacing"
        );
        assert!(debts[0].debt_id.starts_with("debt-vr-replan-3-"));
    }

    /// 540 号：债务上限抬高（maxConsecutiveDebts=5）→ 出窗失败判
    /// defer-and-continue——记 deferred 债 + 清零失败计数 + 续写。
    #[tokio::test]
    async fn audit_failure_defer_and_continue_records_deferred_debt_and_resets() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        verdict_book_dir(root, "vr-defer");
        let runtime = runtime_for(root);
        let config = DaemonConfig::default();
        let governance = crate::models::quality_governance::GovernanceConfig {
            max_consecutive_debts: Some(5),
            ..Default::default()
        };
        write_cycle_state()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .consecutive_failures
            .insert("vr-defer".to_string(), 2);
        let continues =
            handle_audit_failure(&runtime, &config, "vr-defer", 3, &[], Some(&governance)).await;
        assert!(continues);
        {
            let state = write_cycle_state()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            assert!(!state.consecutive_failures.contains_key("vr-defer"));
            assert!(!state.paused_books.contains("vr-defer"));
        }

        let db =
            crate::state::memory_db::MemoryDb::open(root.join("books").join("vr-defer")).unwrap();
        let debts = db.list_debts(None, None).unwrap();
        assert_eq!(debts.len(), 1);
        assert_eq!(debts[0].status, "deferred");
        assert_eq!(debts[0].issue_category, "audit-failure");
    }

    /// 540 号：quality-first → stop-for-replan——暂停但**不记债**
    /// （stop-for-replan 不在 verdictCreatesDebt 集合）。
    #[tokio::test]
    async fn audit_failure_quality_first_stops_for_replan_without_debt() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        verdict_book_dir(root, "vr-qfirst");
        let runtime = runtime_for(root);
        let config = DaemonConfig::default();
        let governance = crate::models::quality_governance::GovernanceConfig {
            policy: Some(crate::models::quality_governance::GovernancePolicy::QualityFirst),
            ..Default::default()
        };
        write_cycle_state()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .consecutive_failures
            .insert("vr-qfirst".to_string(), 2);
        let continues =
            handle_audit_failure(&runtime, &config, "vr-qfirst", 2, &[], Some(&governance)).await;
        assert!(!continues);
        assert!(write_cycle_state()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .paused_books
            .contains("vr-qfirst"));
        let db =
            crate::state::memory_db::MemoryDb::open(root.join("books").join("vr-qfirst")).unwrap();
        assert!(db.list_debts(None, None).unwrap().is_empty());
    }

    #[tokio::test]
    async fn radar_scan_roundtrip_store() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let result = json!({
            "timestamp": "2026-08-15T01:02:03.000Z",
            "marketSummary": "都市题材热度高",
            "recommendations": [ { "platform": "番茄小说" } ]
        });
        save_radar_scan(root, &result).await.unwrap();
        let file = root
            .join("radar")
            .join("scan-2026-08-15T01-02-03-000Z.json");
        assert!(file.is_file());

        let history = load_radar_history(root).await.unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!(history[0]["marketSummary"], "都市题材热度高");
        assert_eq!(history[0]["summaryPreview"], "都市题材热度高");

        // 第二次扫描 + 非扫描文件干扰 → 仍按 file 降序两条。
        save_radar_scan(
            root,
            &json!({ "timestamp": "2026-08-16T00:00:00.000Z", "marketSummary": "次日" }),
        )
        .await
        .unwrap();
        std::fs::write(root.join("radar").join("notes.txt"), "").unwrap();
        let history = load_radar_history(root).await.unwrap();
        assert_eq!(history.len(), 2);
        assert_eq!(history[0]["file"], "scan-2026-08-16T00-00-00-000Z.json");
    }

    /// 286 号：radar 目录缺失 → 空数组（TS catch 返回 []，200 {items:[]}），
    /// 此前 Err 上抛为 500 契约偏差。
    #[tokio::test]
    async fn radar_history_missing_dir_returns_empty() {
        let dir = tempfile::tempdir().unwrap();
        let history = load_radar_history(dir.path()).await.unwrap();
        assert!(history.is_empty());
    }

    // ── 957 号：写法档案域路径穿越守卫（三站同判据同消息，TS 同端点对偶）──

    async fn post_json(
        app: axum::Router,
        method: &str,
        uri: &str,
        body: serde_json::Value,
    ) -> (StatusCode, serde_json::Value) {
        let response = app
            .oneshot(
                axum::http::Request::builder()
                    .method(method)
                    .uri(uri)
                    .header("content-type", "application/json")
                    .body(axum::body::Body::from(body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null),
        )
    }

    /// 959 号：RRF 来源标注——纯词法命中必须标 `["fts5"]`（349 号起调用面实参倒置，
    /// 词法命中被标 `["semantic"]`，召回测试面板「词法降级」下显示「·语义」）；
    /// 响应形态 `{fts,semantic,fused,mode}`（RecallTestCard 契约）+fts 元素四键。
    #[tokio::test]
    async fn hybrid_search_labels_lexical_hits_as_fts5() {
        use crate::utils::local_search::{LocalSearchIndex, SearchDocument};
        let dir = tempfile::tempdir().unwrap();
        book_fixture(dir.path(), "[]");
        let db_path = dir.path().join("books/b1/story/memory.db");
        let index = LocalSearchIndex::new(db_path.to_str().unwrap()).unwrap();
        let doc = |id: &str, kind: &str, source: &str, title: &str, body: &str| SearchDocument {
            id: id.into(),
            scope: "story-memory".into(),
            kind: kind.into(),
            source: source.into(),
            title: title.into(),
            body: body.into(),
            metadata: None,
        };
        index
            .replace_scope(
                "story-memory",
                &[
                    doc(
                        "chapter_summaries-1",
                        "chapter_summary",
                        "story/chapter_summaries.md",
                        "第1章 镜中醒来",
                        "苏檀在坊市对峙中夺回祖符玉佩，玉符异象初显。",
                    ),
                    doc(
                        "current_state-1",
                        "state",
                        "story/current_state.md",
                        "当前状态",
                        "林动修为浅薄，正为七日内应对雷家寻仇做准备。",
                    ),
                ],
            )
            .unwrap();
        index.close();
        let app = axum::Router::new()
            .route(
                "/api/v1/books/{id}/hybrid-search",
                axum::routing::post(post_hybrid_search),
            )
            .with_state(runtime_for(dir.path()));
        let (status, body) = post_json(
            app,
            "POST",
            "/api/v1/books/b1/hybrid-search",
            json!({ "query": "祖符", "k": 5 }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let mut keys: Vec<&str> = body
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, ["fts", "fused", "mode", "semantic"]);
        assert_eq!(body["mode"], "fts5-fallback");
        assert_eq!(body["semantic"], json!([]));
        assert_eq!(body["fts"][0]["id"], "chapter_summaries-1");
        assert_eq!(body["fts"][0]["source"], "story/chapter_summaries.md");
        assert_eq!(body["fts"][0]["title"], "第1章 镜中醒来");
        let fused = body["fused"].as_array().unwrap();
        assert!(!fused.is_empty(), "{body}");
        assert_eq!(fused[0]["id"], "chapter_summaries-1");
        assert!(
            (fused[0]["score"].as_f64().unwrap() - 1.0 / 61.0).abs() < 1e-12,
            "RRF k=60 名次 1"
        );
        for hit in fused {
            assert_eq!(
                hit["sources"],
                json!(["fts5"]),
                "纯词法命中不得标 semantic：{hit}"
            );
        }
    }

    /// 964 号：档案池文本写入形态——`{name, text}` 服务端算指纹落池（与 TS 同端点同
    /// golden：指纹逐字段等于向量表期望、sourceName=档案名）；`language` 显式 en 走英文
    /// 指纹；profile 形态原样；错误面合并消息（name 空/二者皆缺/空白文本/profile null）。
    #[tokio::test]
    async fn save_style_profile_text_form_matches_fingerprint_golden() {
        const GOLDEN: &str = include_str!(
            "../../../packages/studio/src/__tests__/golden/style-fingerprint-vectors.json"
        );
        let golden: Value = serde_json::from_str(GOLDEN).unwrap();
        let vector = |id: &str| {
            golden["vectors"]
                .as_array()
                .unwrap()
                .iter()
                .find(|v| v["id"] == id)
                .cloned()
                .unwrap()
        };
        fn same(a: &Value, b: &Value) -> bool {
            match (a, b) {
                (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
                (Value::Array(x), Value::Array(y)) => {
                    x.len() == y.len() && x.iter().zip(y).all(|(l, r)| same(l, r))
                }
                (Value::Object(x), Value::Object(y)) => {
                    x.len() == y.len()
                        && x.iter().all(|(k, v)| y.get(k).is_some_and(|w| same(v, w)))
                }
                _ => a == b,
            }
        }
        let dir = tempfile::tempdir().unwrap();
        book_fixture(dir.path(), "[]");
        let app = || {
            axum::Router::new()
                .route(
                    "/api/v1/style-profiles",
                    axum::routing::post(save_style_profile),
                )
                .with_state(runtime_for(dir.path()))
        };
        let pool = dir.path().join(".inkos/style-profiles");
        for (name, id, language) in [
            ("热血少年", "zh-dialogue-rhetoric", None),
            ("Noir", "en-prose", Some("en")),
        ] {
            let v = vector(id);
            let mut payload = json!({ "name": name, "text": v["text"] });
            if let Some(language) = language {
                payload["language"] = json!(language);
            }
            let (status, body) = post_json(app(), "POST", "/api/v1/style-profiles", payload).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["name"], name);
            let saved: Value = serde_json::from_str(
                &std::fs::read_to_string(pool.join(format!("{name}.json"))).unwrap(),
            )
            .unwrap();
            assert_eq!(saved, body["profile"], "响应 profile = 落盘全文");
            assert!(saved["analyzedAt"]
                .as_str()
                .is_some_and(|s| s.ends_with('Z')));
            let mut fingerprint = saved.clone();
            fingerprint.as_object_mut().unwrap().remove("analyzedAt");
            let mut expected = v["expected"].clone();
            expected["sourceName"] = json!(name);
            assert!(
                same(&fingerprint, &expected),
                "{id}: saved={fingerprint} golden={expected}"
            );
        }
        let (status, _) = post_json(
            app(),
            "POST",
            "/api/v1/style-profiles",
            json!({ "name": "原形态", "profile": { "a": 1 } }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            serde_json::from_str::<Value>(
                &std::fs::read_to_string(pool.join("原形态.json")).unwrap()
            )
            .unwrap(),
            json!({ "a": 1 })
        );
        for payload in [
            json!({}),
            json!({ "name": "x" }),
            json!({ "name": "x", "text": "   " }),
            json!({ "name": "x", "profile": null }),
            json!({ "name": "  ", "text": "有正文。" }),
        ] {
            let (status, body) =
                post_json(app(), "POST", "/api/v1/style-profiles", payload.clone()).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{payload}");
            assert_eq!(
                body["error"], "name and profile (or text) are required",
                "{payload}"
            );
        }
        let (status, body) = post_json(
            app(),
            "POST",
            "/api/v1/style-profiles",
            json!({ "name": "../evil", "text": "有正文。" }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"], "invalid profile name");
    }

    /// 957 号：档案名穿越（`../../books/b1/book`）=覆写项目内任意 .json——400 且
    /// 目标文件原样；合法中文名照常落盘。
    #[tokio::test]
    async fn save_style_profile_rejects_traversal_names() {
        let dir = tempfile::tempdir().unwrap();
        book_fixture(dir.path(), "[]");
        let book_json = dir.path().join("books/b1/book.json");
        let before = std::fs::read(&book_json).unwrap();
        let app = || {
            axum::Router::new()
                .route(
                    "/api/v1/style-profiles",
                    axum::routing::post(save_style_profile),
                )
                .with_state(runtime_for(dir.path()))
        };
        for evil in [
            "../../books/b1/book",
            "../../../outside",
            "a/b",
            "a\\b",
            "x:y",
        ] {
            let (status, body) = post_json(
                app(),
                "POST",
                "/api/v1/style-profiles",
                json!({ "name": evil, "profile": {} }),
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{evil}");
            assert_eq!(body["error"], "invalid profile name", "{evil}");
        }
        assert_eq!(std::fs::read(&book_json).unwrap(), before);
        let (status, _) = post_json(
            app(),
            "POST",
            "/api/v1/style-profiles",
            json!({ "name": "古风·诗意", "profile": {} }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(dir
            .path()
            .join(".inkos/style-profiles/古风·诗意.json")
            .is_file());
    }

    /// 957 号：绑定名穿越=盘外存在性预言机（inkos.json 在根 → 修复前 200 并落盘绑定）
    /// ——存在性探针之前 400，绑定文件不落盘。
    #[tokio::test]
    async fn save_style_binding_rejects_traversal_before_existence_probe() {
        let dir = tempfile::tempdir().unwrap();
        book_fixture(dir.path(), "[]");
        std::fs::write(dir.path().join("inkos.json"), "{}").unwrap();
        let app = axum::Router::new()
            .route(
                "/api/v1/books/{id}/style-binding",
                axum::routing::put(save_style_binding),
            )
            .with_state(runtime_for(dir.path()));
        let (status, body) = post_json(
            app,
            "PUT",
            "/api/v1/books/b1/style-binding",
            json!({ "profileName": "../../inkos" }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"], "invalid profile name");
        assert!(!dir
            .path()
            .join("books/b1/story/style_binding.json")
            .exists());
    }

    /// 957 号：拆书产物名穿越写出项目根→400；首尾空白与 TS 同 trim 落盘；chapters
    /// 守卫先于名字守卫（双端错误次序一致）。
    #[tokio::test]
    async fn post_deconstruct_rejects_traversal_and_trims_like_ts() {
        let dir = tempfile::tempdir().unwrap();
        book_fixture(dir.path(), "[]");
        let app = || {
            axum::Router::new()
                .route(
                    "/api/v1/books/{id}/deconstruct",
                    axum::routing::post(post_deconstruct),
                )
                .with_state(runtime_for(dir.path()))
        };
        let chapters = json!([{ "chapter": 1, "characters": ["林昭"], "events": "事件" }]);
        let (status, body) = post_json(
            app(),
            "POST",
            "/api/v1/books/b1/deconstruct",
            json!({ "name": "../../../../escaped", "chapters": chapters }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"], "invalid export name");
        assert!(!dir.path().join("escaped.md").exists());
        // chapters 守卫在前：空 chapters + 坏名 → chapters is required（TS 同次序）。
        let (status, body) = post_json(
            app(),
            "POST",
            "/api/v1/books/b1/deconstruct",
            json!({ "name": "../x", "chapters": [] }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"], "chapters is required");
        // 首尾空白 trim 后落盘（957 前 Rust 腿保留原串：文件名带空白与 TS 不同源）。
        let (status, _) = post_json(
            app(),
            "POST",
            "/api/v1/books/b1/deconstruct",
            json!({ "name": "  拆书·卷二  ", "chapters": chapters }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(dir
            .path()
            .join("books/b1/story/deconstruction/拆书·卷二.md")
            .is_file());
    }

    /// 1823 号（残渣清偿咬合）：db 分支（携 memory.db 的存量书）的 promises 透传
    /// 以正典 state hooks.json 为优先源——1819 号 M4 变异「摘除结构化章号透传」
    /// 未复原随 bbdd084c 入库后，此分支只剩 markdown 镜像一源（镜像 7 冒充正典 9、
    /// kind 丢键）。duel 夹具书无 memory.db 走不到本分支，故这里的活体路由测试
    /// 是该分支的第一道咬合：JSON=9 压过镜像=7、kind 透传（变异两处各咬一牙）。
    #[tokio::test]
    async fn promises_db_branch_json_priority_over_mirror() {
        let dir = tempfile::tempdir().unwrap();
        let book = dir.path().join("books").join("b1");
        std::fs::create_dir_all(book.join("story").join("state")).unwrap();
        std::fs::create_dir_all(book.join("chapters")).unwrap();
        // memory.db 在场 → has_db 分支；sqlite 8 列不落结构化章号/kind（expected_payoff
        // 留空——自由文本正则也不得成为数据来源，镜像/正典二选一才可判优先级）。
        {
            let db = crate::state::memory_db::MemoryDb::open(&book).unwrap();
            db.upsert_hook(&crate::state::memory_db::StoredHook {
                hook_id: "H01".into(),
                start_chapter: 1,
                r#type: "mystery".into(),
                status: "open".into(),
                last_advanced_chapter: 2,
                expected_payoff: String::new(),
                payoff_timing: String::new(),
                notes: "镜框后的字条".into(),
            })
            .unwrap();
        }
        // markdown 镜像：第 15 列 = 7（与正典 9 相异——同值即掩蔽咬合，1701 号教训）。
        std::fs::write(
            book.join("story").join("pending_hooks.md"),
            "| hook_id | 起始章节 | 类型 | 状态 | 最近推进 | 预期回收 | 回收节奏 | 上游依赖 | 回收卷 | 核心 | 半衰期 | 升级 | 备注 | 分类 | 预计回收章 |\n\
             | H01 | 1 | mystery | open | 2 | 镜中的信 | slow-burn | 无 |  | 否 |  |  | 镜框后的字条 | suspense | 7 |",
        )
        .unwrap();
        // 正典 state JSON：expectedPayoffChapter=9 + kind。
        std::fs::write(
            book.join("story").join("state").join("hooks.json"),
            r#"{"hooks":[{"hookId":"H01","startChapter":1,"type":"mystery","status":"open","lastAdvancedChapter":2,"expectedPayoff":"镜中的信","notes":"镜框后的字条","expectedPayoffChapter":9,"kind":"suspense"}]}"#,
        )
        .unwrap();
        let app = axum::Router::new()
            .route("/api/v1/books/{id}/promises", get(get_promises))
            .with_state(runtime_for(dir.path()));
        let response = app
            .oneshot(
                axum::http::Request::builder()
                    .method("GET")
                    .uri("/api/v1/books/b1/promises")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&bytes).unwrap_or_else(|error| {
            panic!(
                "promises 响应非 JSON（status {status}）：{error}；原文：{}",
                String::from_utf8_lossy(&bytes)
            )
        });
        let timeline = parsed["timeline"]
            .as_array()
            .unwrap_or_else(|| panic!("promises 响应非时间线形状：{parsed}"));
        assert_eq!(timeline.len(), 1);
        assert_eq!(timeline[0]["hookId"], "H01");
        // 正典 JSON 优先：9（而非镜像 7，也非缺失——三态互斥，恰一态为真）。
        assert_eq!(
            timeline[0]["expectedPayoffChapter"], 9,
            "正典 state JSON 的章号必须压过 markdown 镜像（M4 变异=7 或缺键即此红）：{parsed}"
        );
        assert_eq!(
            timeline[0]["kind"], "suspense",
            "正典 state JSON 的 kind 必须透传（M4 变异=缺键即此红）：{parsed}"
        );
    }

    /// 1823 号（残渣清偿咬合）：quality-trend db 分支的延后族排除 + 台账第 15 列
    /// 补齐——1821 号 M12 变异「延后族排除摘除」在此分支未复原（9 词旧表 vs
    /// TS/正典分支 22 词），携 memory.db 的存量书 deferred 钩闯入紧迫度排序。
    /// 变异=H05（deferred）出现在 urgency 即此红。
    #[tokio::test]
    async fn quality_trend_db_branch_excludes_deferred_and_fills_md_column() {
        let dir = tempfile::tempdir().unwrap();
        let book = dir.path().join("books").join("b1");
        std::fs::create_dir_all(book.join("story")).unwrap();
        {
            let db = crate::state::memory_db::MemoryDb::open(&book).unwrap();
            for (hook_id, status) in [("H01", "open"), ("H05", "deferred")] {
                db.upsert_hook(&crate::state::memory_db::StoredHook {
                    hook_id: hook_id.into(),
                    start_chapter: 1,
                    r#type: "emotion".into(),
                    status: status.into(),
                    last_advanced_chapter: 1,
                    expected_payoff: String::new(),
                    payoff_timing: String::new(),
                    notes: "苏檀线".into(),
                })
                .unwrap();
            }
        }
        // 台账第 15 列：H01=8（sqlite 不落 → md 是 db 分支唯一章号源）；H05=9（延后
        // 排除后不可见——若排除失效，9 会随 H05 一起冒出来）。
        std::fs::write(
            book.join("story").join("pending_hooks.md"),
            "| hook_id | 起始章节 | 类型 | 状态 | 最近推进 | 预期回收 | 回收节奏 | 上游依赖 | 回收卷 | 核心 | 半衰期 | 升级 | 备注 | 分类 | 预计回收章 |\n\
             | H01 | 1 | emotion | open | 1 | 苏檀婚约 | near-term | 无 |  | 否 |  |  | 苏檀线 | emotion | 8 |\n\
             | H05 | 1 | emotion | deferred | 0 | 苏檀婚约 | near-term | 无 |  | 否 |  |  | 苏檀线 | emotion | 9 |",
        )
        .unwrap();
        let app = axum::Router::new()
            .route("/api/v1/books/{id}/quality-trend", get(get_quality_trend))
            .with_state(runtime_for(dir.path()));
        let response = app
            .oneshot(
                axum::http::Request::builder()
                    .method("GET")
                    .uri("/api/v1/books/b1/quality-trend")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        let urgency = parsed["urgency"].as_array().unwrap();
        let ids: Vec<&str> = urgency
            .iter()
            .map(|entry| entry["hookId"].as_str().unwrap())
            .collect();
        assert_eq!(
            ids,
            ["H01"],
            "延后（deferred）必须被排除出紧迫度排序（M12 变异=H05 闯入即此红）：{parsed}"
        );
        // 台账补齐 + 结构化判定面：targetChapter=8、confidence=explicit（自由文本为空，
        // 唯一章号源=台账第 15 列）。
        assert_eq!(
            urgency[0]["targetChapter"], 8,
            "台账第 15 列必须补齐 db 分支章号：{parsed}"
        );
        assert_eq!(
            urgency[0]["confidence"], "explicit",
            "台账章号须判 explicit：{parsed}"
        );
    }
}

// ── R4/363 号：三库资产（项目级 .inkos/asset-library/{kind}.json；种子兜底）──

fn parse_library_kind(raw: &str) -> Option<crate::utils::asset_library::AssetKind> {
    crate::utils::asset_library::AssetKind::parse(raw)
}

pub async fn get_asset_library(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path(kind_raw): axum::extract::Path<String>,
) -> impl IntoResponse {
    let Some(kind) = parse_library_kind(&kind_raw) else {
        return flat_error(StatusCode::BAD_REQUEST, String::from("invalid kind"));
    };
    match crate::utils::asset_library::list_assets(runtime.state.project_root(), kind) {
        Ok((assets, seeded)) => (
            StatusCode::OK,
            Json(json!({ "kind": kind.as_str(), "assets": assets, "seeded": seeded })),
        )
            .into_response(),
        Err(error) => flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

#[derive(Debug, serde::Deserialize)]
pub struct UpsertAssetBody {
    pub asset: Value,
}

pub async fn put_asset_library_asset(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path(kind_raw): axum::extract::Path<String>,
    Json(body): Json<UpsertAssetBody>,
) -> impl IntoResponse {
    let Some(kind) = parse_library_kind(&kind_raw) else {
        return flat_error(StatusCode::BAD_REQUEST, String::from("invalid kind"));
    };
    let outcome =
        crate::utils::asset_library::upsert_asset(runtime.state.project_root(), kind, &body.asset);
    if !outcome.errors.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "errors": outcome.errors })),
        )
            .into_response();
    }
    (
        StatusCode::OK,
        Json(serde_json::to_value(&outcome).unwrap_or_default()),
    )
        .into_response()
}

pub async fn delete_asset_library_asset(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path((kind_raw, id)): axum::extract::Path<(String, String)>,
) -> impl IntoResponse {
    let Some(kind) = parse_library_kind(&kind_raw) else {
        return flat_error(StatusCode::BAD_REQUEST, String::from("invalid kind"));
    };
    match crate::utils::asset_library::delete_asset(runtime.state.project_root(), kind, &id) {
        Ok((true, _, assets)) => (
            StatusCode::OK,
            Json(json!({ "ok": true, "assets": assets })),
        )
            .into_response(),
        Ok((false, Some(reason), _)) => {
            let status = if reason.contains("builtin seeds") {
                StatusCode::BAD_REQUEST
            } else {
                StatusCode::NOT_FOUND
            };
            flat_error(status, reason)
        }
        Ok((false, None, _)) => flat_error(StatusCode::NOT_FOUND, String::from("asset not found")),
        Err(error) => flat_error(StatusCode::INTERNAL_SERVER_ERROR, error),
    }
}

pub async fn export_asset_library(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path(kind_raw): axum::extract::Path<String>,
) -> impl IntoResponse {
    let Some(kind) = parse_library_kind(&kind_raw) else {
        return flat_error(StatusCode::BAD_REQUEST, String::from("invalid kind"));
    };
    let (assets, _) =
        match crate::utils::asset_library::list_assets(runtime.state.project_root(), kind) {
            Ok(snapshot) => snapshot,
            Err(error) => return flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        };
    let body = crate::utils::asset_library::build_asset_library_export(&assets);
    (
        StatusCode::OK,
        [
            ("Content-Type", "application/json; charset=utf-8"),
            (
                "Content-Disposition",
                Box::leak(
                    format!("attachment; filename=\"asset-library-{kind_raw}.json\"")
                        .into_boxed_str(),
                ),
            ),
        ],
        body,
    )
        .into_response()
}

pub async fn import_asset_library(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path(kind_raw): axum::extract::Path<String>,
    body: String,
) -> impl IntoResponse {
    let Some(kind) = parse_library_kind(&kind_raw) else {
        return flat_error(StatusCode::BAD_REQUEST, String::from("invalid kind"));
    };
    let parsed = crate::utils::asset_library::parse_asset_library_import(&body);
    if parsed.assets.is_empty() && !parsed.errors.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "errors": parsed.errors })),
        )
            .into_response();
    }
    let (existing, _) =
        match crate::utils::asset_library::list_assets(runtime.state.project_root(), kind) {
            Ok(snapshot) => snapshot,
            Err(error) => return flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
        };
    let merged = crate::utils::asset_library::merge_asset_library(&existing, &parsed.assets);
    if let Err(error) =
        crate::utils::asset_library::save_assets(runtime.state.project_root(), kind, &merged.merged)
    {
        return flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
    }
    (
        StatusCode::OK,
        Json(json!({
            "added": merged.added,
            "skipped": merged.skipped,
            "overwritten": merged.overwritten,
            "errors": parsed.errors,
            "assets": merged.merged,
        })),
    )
        .into_response()
}

/// R4/364 号：库资产两段式采用（通用样本≠本书世界——写入本书材料池，进 G1 召回链）。
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdoptLibraryAssetsBody {
    #[serde(default)]
    pub refs: Vec<AssetRef>,
    #[serde(default)]
    pub language: Option<String>,
}

pub async fn adopt_library_assets(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path(book_id): axum::extract::Path<String>,
    Json(body): Json<AdoptLibraryAssetsBody>,
) -> impl IntoResponse {
    if body.refs.is_empty() {
        return flat_error(StatusCode::BAD_REQUEST, String::from("refs are required"));
    }
    let language = crate::utils::language::infer_language(body.language.as_deref());
    let materials_dir = runtime
        .state
        .project_root()
        .join(".inkos")
        .join("materials");
    let _ = std::fs::create_dir_all(&materials_dir);
    let mut published: Vec<Value> = Vec::new();
    for reference in body.refs.iter().take(12) {
        let Some(kind) = crate::utils::asset_library::AssetKind::parse(&reference.kind) else {
            continue;
        };
        let (assets, _) =
            crate::utils::asset_library::list_assets(runtime.state.project_root(), kind)
                .unwrap_or_else(|_| (Vec::new(), false));
        let Some(asset) = assets.iter().find(|asset| asset.id == reference.id) else {
            continue;
        };
        let header = crate::utils::asset_library::render_adoption_header(asset, &book_id, language);
        let samples_block = if asset.samples.is_empty() {
            String::new()
        } else {
            let items: Vec<String> = asset
                .samples
                .iter()
                .map(|sample| format!("- {sample}"))
                .collect();
            format!("\n## Samples\n\n{}\n", items.join("\n"))
        };
        let markdown = format!("{header}\n{}\n{samples_block}", asset.body);
        let safe: String = format!("lib-{}-{}-{}", reference.kind, asset.id, book_id)
            .chars()
            .map(|c| {
                if c.is_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '-'
                }
            })
            .take(80)
            .collect();
        let material_id = safe;
        if let Err(error) =
            std::fs::write(materials_dir.join(format!("{material_id}.md")), &markdown)
        {
            return flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
        }
        let manifest = json!({
            "id": material_id,
            "title": format!("{}（库资产）", asset.name),
            "kind": "text",
            "purpose": "reference",
            "source": "library",
            "mimeType": "text/markdown",
            "markdownPath": format!(".inkos/materials/{material_id}.md"),
        });
        if let Err(error) = std::fs::write(
            materials_dir.join(format!("{material_id}.json")),
            serde_json::to_string_pretty(&manifest).unwrap_or_default(),
        ) {
            return flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string());
        }
        published
            .push(json!({ "materialId": material_id, "kind": reference.kind, "id": asset.id }));
    }
    (StatusCode::OK, Json(json!({ "published": published }))).into_response()
}

// ── R5/366 号：书级反AI规则 + G13 经验条目 ──

fn read_rules_file(book_dir: &Path, file: &str, key: &str) -> Value {
    let raw = std::fs::read_to_string(book_dir.join("story").join(file)).unwrap_or_default();
    let parsed: Value = serde_json::from_str(&raw).unwrap_or(json!({}));
    let items = parsed
        .get(key)
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut map = serde_json::Map::new();
    map.insert(key.to_string(), Value::Array(items));
    Value::Object(map)
}

pub async fn get_anti_ai_rules(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path(book_id): axum::extract::Path<String>,
) -> impl IntoResponse {
    let book_dir = runtime.state.project_root().join("books").join(&book_id);
    // R22/392 号：GET 种子兜底——文件缺失/损坏/rules 键缺失 → 内置种子
    // （seeded=true，内存态不落盘）；显式空规则 = 用户选择，不回填。
    let rules_array = std::fs::read_to_string(book_dir.join("story").join("anti_ai_rules.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|parsed| parsed.get("rules").and_then(Value::as_array).cloned());
    match rules_array {
        Some(rules) => (
            StatusCode::OK,
            Json(json!({ "rules": rules, "seeded": false })),
        )
            .into_response(),
        None => (
            StatusCode::OK,
            Json(json!({
                "rules": crate::utils::rule_experience_engine::anti_ai_rule_seeds(),
                "seeded": true,
            })),
        )
            .into_response(),
    }
}

#[derive(Debug, serde::Deserialize)]
pub struct PutRulesBody {
    pub rules: Vec<Value>,
}

pub async fn put_anti_ai_rules(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path(book_id): axum::extract::Path<String>,
    Json(body): Json<PutRulesBody>,
) -> impl IntoResponse {
    let mut valid: Vec<Value> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    for (index, raw) in body.rules.iter().enumerate() {
        let result = crate::utils::rule_experience_engine::validate_anti_ai_rule(raw);
        match result.rule {
            Some(rule) => valid.push(serde_json::to_value(&rule).unwrap_or_default()),
            None => {
                for message in result.errors {
                    errors.push(format!("rules[{index}] {message}"));
                }
            }
        }
    }
    if !errors.is_empty() {
        return (StatusCode::BAD_REQUEST, Json(json!({ "errors": errors }))).into_response();
    }
    let story_dir = runtime
        .state
        .project_root()
        .join("books")
        .join(&book_id)
        .join("story");
    let _ = std::fs::create_dir_all(&story_dir);
    match std::fs::write(
        story_dir.join("anti_ai_rules.json"),
        serde_json::to_string_pretty(&json!({ "version": 1, "rules": valid })).unwrap_or_default(),
    ) {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true, "rules": valid }))).into_response(),
        Err(error) => flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub async fn get_experience_entries(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path(book_id): axum::extract::Path<String>,
) -> impl IntoResponse {
    let book_dir = runtime.state.project_root().join("books").join(&book_id);
    (
        StatusCode::OK,
        Json(read_rules_file(&book_dir, "experience.json", "entries")),
    )
        .into_response()
}

#[derive(Debug, serde::Deserialize)]
pub struct PutExperienceBody {
    pub entries: Vec<crate::utils::rule_experience_engine::ExperienceEntry>,
}

pub async fn put_experience_entries(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path(book_id): axum::extract::Path<String>,
    Json(body): Json<PutExperienceBody>,
) -> impl IntoResponse {
    let path = runtime
        .state
        .project_root()
        .join("books")
        .join(&book_id)
        .join("story")
        .join("experience.json");
    let existing: Vec<crate::utils::rule_experience_engine::ExperienceEntry> =
        std::fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .and_then(|parsed| {
                parsed
                    .get("entries")
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|item| serde_json::from_value(item.clone()).ok())
                            .collect()
                    })
            })
            .unwrap_or_default();
    let merged =
        crate::utils::rule_experience_engine::merge_experience_entries(&existing, &body.entries);
    let _ = std::fs::create_dir_all(path.parent().unwrap_or(Path::new(".")));
    match std::fs::write(
        &path,
        serde_json::to_string_pretty(&json!({ "version": 1, "entries": merged.merged }))
            .unwrap_or_default(),
    ) {
        // 705 号：响应镜像 fork TS（{ok, entries}；added 计数键无消费方无测试锁定，省键）。
        Ok(()) => (
            StatusCode::OK,
            Json(json!({ "ok": true, "entries": merged.merged })),
        )
            .into_response(),
        Err(error) => flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

pub async fn delete_experience_entry(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path((book_id, entry_id)): axum::extract::Path<(String, String)>,
) -> impl IntoResponse {
    let path = runtime
        .state
        .project_root()
        .join("books")
        .join(&book_id)
        .join("story")
        .join("experience.json");
    let entries: Vec<crate::utils::rule_experience_engine::ExperienceEntry> =
        std::fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .and_then(|parsed| {
                parsed
                    .get("entries")
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|item| serde_json::from_value(item.clone()).ok())
                            .collect()
                    })
            })
            .unwrap_or_default();
    let remaining: Vec<crate::utils::rule_experience_engine::ExperienceEntry> = entries
        .iter()
        .filter(|entry| entry.id != entry_id)
        .cloned()
        .collect();
    if remaining.len() == entries.len() {
        return flat_error(
            StatusCode::NOT_FOUND,
            format!("entry not found: {entry_id}"),
        );
    }
    match std::fs::write(
        &path,
        serde_json::to_string_pretty(&json!({ "version": 1, "entries": remaining }))
            .unwrap_or_default(),
    ) {
        Ok(()) => (
            StatusCode::OK,
            Json(json!({ "ok": true, "entries": remaining })),
        )
            .into_response(),
        Err(error) => flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

/// R13/382 号：写作数据聚合（产出节奏/通过率/token 成本；纯索引聚合）。
/// R15/384 号：市场包导入预览（零落盘——解析+预估新增/覆盖/跳过）。
pub async fn preview_asset_library_import(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path(kind_raw): axum::extract::Path<String>,
    body: String,
) -> impl IntoResponse {
    let Some(kind) = crate::utils::asset_library::AssetKind::parse(&kind_raw) else {
        return flat_error(StatusCode::BAD_REQUEST, String::from("invalid kind"));
    };
    let parsed = crate::utils::asset_library::parse_asset_library_import(&body);
    if parsed.assets.is_empty() && !parsed.errors.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "errors": parsed.errors })),
        )
            .into_response();
    }
    let (existing, _) =
        crate::utils::asset_library::list_assets(runtime.state.project_root(), kind)
            .unwrap_or_else(|_| (Vec::new(), false));
    let merged = crate::utils::asset_library::merge_asset_library(&existing, &parsed.assets);
    let samples: Vec<serde_json::Value> = parsed
        .assets
        .iter()
        .map(|asset| json!({ "id": asset.id, "name": asset.name, "kind": asset.kind.as_str() }))
        .collect();
    (
        StatusCode::OK,
        Json(json!({
            "added": merged.added,
            "overwritten": merged.overwritten,
            "skipped": merged.skipped,
            "errors": parsed.errors,
            "samples": samples,
        })),
    )
        .into_response()
}

// ── R20/390 号：系列正典共享（项目级 .inkos/series/{seriesId}.json；全局级不带 bookId）──

pub async fn get_series_canon(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path(series_id): axum::extract::Path<String>,
) -> impl IntoResponse {
    if !crate::utils::series_canon::is_valid_series_id(&series_id) {
        return flat_error(StatusCode::BAD_REQUEST, String::from("invalid series id"));
    }
    let file =
        crate::utils::series_canon::load_series_canon(runtime.state.project_root(), &series_id)
            .unwrap_or(crate::utils::series_canon::SeriesCanonFile {
                version: crate::utils::series_canon::SERIES_CANON_VERSION,
                series_id: series_id.clone(),
                entries: Vec::new(),
            });
    (
        StatusCode::OK,
        Json(serde_json::to_value(&file).unwrap_or_default()),
    )
        .into_response()
}

#[derive(Debug, serde::Deserialize)]
pub struct PutSeriesCanonBody {
    pub entries: Value,
}

pub async fn put_series_canon(
    State(runtime): State<BooksRuntime>,
    axum::extract::Path(series_id): axum::extract::Path<String>,
    Json(body): Json<PutSeriesCanonBody>,
) -> impl IntoResponse {
    if !crate::utils::series_canon::is_valid_series_id(&series_id) {
        return flat_error(StatusCode::BAD_REQUEST, String::from("invalid series id"));
    }
    if !body.entries.is_array() {
        return flat_error(
            StatusCode::BAD_REQUEST,
            String::from("entries array required"),
        );
    }
    let parsed = crate::utils::series_canon::parse_series_canon_file(&json!({
        "version": crate::utils::series_canon::SERIES_CANON_VERSION,
        "seriesId": series_id,
        "entries": body.entries,
    }));
    let Some(parsed) = parsed else {
        return flat_error(
            StatusCode::BAD_REQUEST,
            String::from("invalid series canon payload"),
        );
    };
    let entry_count = parsed.entries.len();
    match crate::utils::series_canon::save_series_canon(runtime.state.project_root(), &parsed) {
        Ok(()) => (
            StatusCode::OK,
            Json(json!({ "ok": true, "entries": entry_count })),
        )
            .into_response(),
        Err(error) => flat_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    }
}

/// R13/411 号：写作数据行面（GET /api/v1/writing-stats-rows，全局遍历各书
/// chapter index）。对齐 382 号双端异构声明——TS /writing-stats 服务端聚合，
/// Rust 返回 rows 行数据由前端同一纯函数（aggregateWritingStats）聚合。
/// 单书索引缺失跳过（对齐 TS catch 语义）。
pub async fn get_writing_stats_rows(State(runtime): State<BooksRuntime>) -> impl IntoResponse {
    let mut rows: Vec<serde_json::Value> = Vec::new();
    let book_ids = runtime.state.list_books().await;
    for book_id in book_ids {
        let index = match runtime.state.load_chapter_index(&book_id).await {
            Ok(index) => index,
            Err(_) => continue,
        };
        for meta in index {
            rows.push(serde_json::json!({
                "bookId": book_id,
                "updatedAt": meta.updated_at,
                "wordCount": meta.word_count,
                // serde rename 值即 TS status 字面（"audit-passed" 等）。
                "status": meta.status,
                "totalTokens": meta.token_usage.map(|t| t.total_tokens),
            }));
        }
    }
    (StatusCode::OK, Json(json!({ "rows": rows }))).into_response()
}

/// R51/1653 号：日产出账本行面（GET /api/v1/writing-log-rows，全局遍历各书
/// `.inkos/writing-log.jsonl`）。行 = `{bookId, ts, chapterNum, before,
/// after}` 四键 + bookId；dayKey 由消费端（前端本地时区）计算——服务端零
/// 时区依赖（与 TS 同构行面；writing-stats 双端异构声明在账本面对称改良
/// 为双端同构行面）。
pub async fn get_writing_log_rows(State(runtime): State<BooksRuntime>) -> impl IntoResponse {
    let mut rows: Vec<serde_json::Value> = Vec::new();
    for book_id in runtime.state.list_books().await {
        let log =
            crate::utils::writing_log::load_writing_log(&runtime.state.book_dir(&book_id)).await;
        for entry in log {
            rows.push(serde_json::json!({
                "bookId": book_id,
                "ts": entry.ts,
                "chapterNum": entry.chapter_num,
                "before": entry.before,
                "after": entry.after,
            }));
        }
    }
    (StatusCode::OK, Json(json!({ "rows": rows }))).into_response()
}
