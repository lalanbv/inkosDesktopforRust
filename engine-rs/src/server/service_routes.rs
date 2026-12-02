//! services / cover 域端点（server.ts L3705-L4177 / L3854-L3953）。
//!
//! - services 列表/配置/密钥/模型发现（11 端点）
//! - cover 封面配置/密钥（4 端点）
//!
//! 错误形态注意：本域 400 多为**平铺** `{error: 文案}` 或 `{ok:false, error}`
//! （非 ApiError 结构）；`/test` 为两步验证 B12 形状 `{probe, chat}`。

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use serde_json::{json, Map, Value};

use crate::llm::cover_providers::{
    cover_secret_key, normalize_cover_base_url, resolve_cover_provider_preset,
    COVER_PROVIDER_PRESETS,
};
use crate::llm::probe::{list_models_for_service, probe_models_from_upstream};
use crate::llm::providers_bank::{get_all_endpoints, get_endpoint};
use crate::llm::secrets::{load_secrets, save_secrets};
use crate::llm::service_presets::{
    guess_service_from_base_url, resolve_service_preset, resolve_service_provider_family,
    ProviderFamily,
};
use crate::server::books_routes::BooksRuntime;
use crate::server::project_config_routes::{
    config_refused, load_raw_config, load_raw_config_for_update, save_raw_config,
};
use crate::utils::llm_endpoint_auth::is_api_key_optional_for_endpoint;
use crate::utils::llm_env::{global_env_path, read_env_config_values};

// ── 服务配置条目（server.ts ServiceConfigEntry + 归一/合并） ────────

/// 服务配置条目（serde camelCase 对齐 TS ServiceConfigEntry 序列化形态）。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ServiceConfigEntry {
    pub service: String,
    pub name: Option<String>,
    pub base_url: Option<String>,
    /// 1666 号：服务级模型清单（Node 腿自定义服务的模型列表键）。Rust 腿不
    /// 消费，但**归一透传**——此前持久化形态没有该键，Rust 腿一次 PUT 就抹掉
    /// Node 腿为自定义服务保存的模型清单（「归一不丢键」同族，反向）。
    pub models: Option<Vec<String>>,
    pub temperature: Option<f64>,
    pub max_tokens: Option<f64>,
    pub api_format: Option<String>,
    pub stream: Option<bool>,
    /// R55/1661 号：用量预算软顶（token/日、token/月；无=不限）。
    pub daily_token_budget: Option<u64>,
    pub monthly_token_budget: Option<u64>,
    /// 100% 发送前确认门（可关闭=仅告警；缺省开）。
    pub confirm_at_budget: Option<bool>,
    /// R79/1726 号：服务级在途上限（缺省不限——None 不落盘）。
    pub max_in_flight: Option<u64>,
}

impl ServiceConfigEntry {
    fn to_json(&self) -> Value {
        let mut map = Map::new();
        map.insert("service".into(), json!(self.service));
        if let Some(name) = &self.name {
            map.insert("name".into(), json!(name));
        }
        if let Some(base_url) = &self.base_url {
            if !base_url.is_empty() {
                map.insert("baseUrl".into(), json!(base_url));
            }
        }
        if let Some(models) = &self.models {
            map.insert("models".into(), json!(models));
        }
        if let Some(temperature) = self.temperature {
            map.insert("temperature".into(), json!(temperature));
        }
        if let Some(max_tokens) = self.max_tokens {
            map.insert("maxTokens".into(), json!(max_tokens));
        }
        if let Some(api_format) = &self.api_format {
            map.insert("apiFormat".into(), json!(api_format));
        }
        if let Some(stream) = self.stream {
            map.insert("stream".into(), json!(stream));
        }
        // R55/1661 号：预算软顶键（缺省不落盘——存量零迁移）。
        if let Some(daily) = self.daily_token_budget {
            map.insert("dailyTokenBudget".into(), json!(daily));
        }
        if let Some(monthly) = self.monthly_token_budget {
            map.insert("monthlyTokenBudget".into(), json!(monthly));
        }
        if let Some(confirm) = self.confirm_at_budget {
            map.insert("confirmAtBudget".into(), json!(confirm));
        }
        // R79/1726 号：服务级在途上限（缺省不落盘——存量零迁移）。
        if let Some(max_in_flight) = self.max_in_flight {
            map.insert("maxInFlight".into(), json!(max_in_flight));
        }
        Value::Object(map)
    }

    fn from_json(entry: &Value) -> Self {
        let str_field = |key: &str| {
            entry
                .get(key)
                .and_then(Value::as_str)
                .map(|s| s.to_string())
        };
        ServiceConfigEntry {
            service: str_field("service")
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "custom".into()),
            name: str_field("name").filter(|s| !s.is_empty()),
            base_url: str_field("baseUrl").filter(|s| !s.is_empty()),
            models: models_field(entry),
            temperature: entry.get("temperature").and_then(Value::as_f64),
            max_tokens: entry.get("maxTokens").and_then(Value::as_f64),
            api_format: str_field("apiFormat").filter(|v| v == "chat" || v == "responses"),
            stream: entry.get("stream").and_then(Value::as_bool),
            daily_token_budget: budget_field(entry, "dailyTokenBudget"),
            monthly_token_budget: budget_field(entry, "monthlyTokenBudget"),
            confirm_at_budget: entry.get("confirmAtBudget").and_then(Value::as_bool),
            // R79/1726 号：maxInFlight（正整数；非法/缺省 None）。
            max_in_flight: entry
                .get("maxInFlight")
                .and_then(Value::as_u64)
                .filter(|v| *v >= 1),
        }
    }

    /// 字段级合并：`update` 里出现的字段（`Some`）覆盖，未出现的保留旧值。
    /// `service` 恒取更新值（对象形态的键即服务 id）。两个出现即生效的键见
    /// [`UpdatePresence`]：带了空 `models` 数组 = 清空；`temperature: null` =
    /// 恢复默认（删除）。
    fn merged_with(
        self,
        update: ServiceConfigEntry,
        presence: UpdatePresence,
    ) -> ServiceConfigEntry {
        ServiceConfigEntry {
            service: update.service,
            name: update.name.or(self.name),
            base_url: update.base_url.or(self.base_url),
            models: if presence.models_array {
                update.models
            } else {
                update.models.or(self.models)
            },
            temperature: if presence.temperature_null {
                None
            } else {
                update.temperature.or(self.temperature)
            },
            max_tokens: update.max_tokens.or(self.max_tokens),
            api_format: update.api_format.or(self.api_format),
            stream: update.stream.or(self.stream),
            daily_token_budget: update.daily_token_budget.or(self.daily_token_budget),
            monthly_token_budget: update.monthly_token_budget.or(self.monthly_token_budget),
            confirm_at_budget: update.confirm_at_budget.or(self.confirm_at_budget),
            max_in_flight: update.max_in_flight.or(self.max_in_flight),
        }
    }
}

/// 服务级模型清单解析（TS `normalizeServiceModelIds` 的宽松子集）：非字符串
/// 项与空串丢弃；清洗后为空 = 未设（不落盘）。
fn models_field(value: &Value) -> Option<Vec<String>> {
    let items: Vec<String> = value
        .get("models")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    (!items.is_empty()).then_some(items)
}

/// 1666 号：服务条目**持久化形态的全键样本**（每个可落盘键都置非默认值）——
/// 键集 parity 守卫的夹具来源（`tests/project_config_keyset_fixture.rs` →
/// `fixtures/project-config-keyset.json` 的 `serviceEntryPersistedFull`）。
///
/// 为什么需要：配置 schema 结构体 `LLMServiceEntry`（serde，对未知键宽容）与
/// 这里的 `ServiceConfigEntry`（PUT 的落盘形态）是**两个类型**；原守卫只盯
/// 前者，后者新增的键（预算三键 / maxTokens）对 TS 的 strict zod schema
/// 不可见——预算键一旦真落盘，Node 回退腿加载项目配置即崩。新增字段时本
/// 函数须同步置值，否则 Rust 守卫与 TS 键集比对同时给出信号。
pub fn service_config_entry_full_key_sample() -> Value {
    ServiceConfigEntry {
        service: "custom".into(),
        name: Some("FixtureFull".into()),
        base_url: Some("https://svc.example.com/v1".into()),
        models: Some(vec!["fixture-model-a".into(), "fixture-model-b".into()]),
        temperature: Some(0.5),
        max_tokens: Some(4096.0),
        api_format: Some("chat".into()),
        stream: Some(true),
        daily_token_budget: Some(1000),
        monthly_token_budget: Some(50000),
        confirm_at_budget: Some(false),
        max_in_flight: Some(4),
    }
    .to_json()
}

/// 预算软顶键解析：**正整数**才算已配置（TS 归一 `Number.isInteger(v) && v > 0`
/// 同款）。1666 号：此前 `as_u64` 放行 0——零预算在 Rust 腿落盘后，budget-status
/// 对它做除零（inf → 恒 over、每次发送都弹确认门、ratio 序列化成 null），而 TS
/// 归一层把 0 当「未设」。0 = 未设预算（None = 不限）。
fn budget_field(value: &Value, key: &str) -> Option<u64> {
    value
        .get(key)
        .and_then(Value::as_u64)
        .filter(|cap| *cap > 0)
}

/// `custom:Name` / `custom`。对齐 TS `isCustomServiceId`。
fn is_custom_service_id(service_id: &str) -> bool {
    service_id == "custom" || service_id.starts_with("custom:")
}

/// 条目存储键：custom → `custom:{name ?? "Custom"}`。对齐 TS `serviceConfigKey`。
pub(crate) fn service_config_key(entry: &ServiceConfigEntry) -> String {
    if entry.service == "custom" {
        format!("custom:{}", entry.name.as_deref().unwrap_or("Custom"))
    } else {
        entry.service.clone()
    }
}

/// 对象形态键归一（`custom:Name` → name 解码；`custom` → name 字段）。
/// 对齐 TS `normalizeServiceEntry`。
fn normalize_service_entry(service_id: &str, value: &Value) -> ServiceConfigEntry {
    let str_field = |key: &str| {
        value
            .get(key)
            .and_then(Value::as_str)
            .map(|s| s.to_string())
    };
    let optional_base = || str_field("baseUrl").filter(|s| !s.is_empty());
    let models = models_field(value);
    let temperature = value.get("temperature").and_then(Value::as_f64);
    let max_tokens = value.get("maxTokens").and_then(Value::as_f64);
    let api_format = str_field("apiFormat").filter(|v| v == "chat" || v == "responses");
    let stream = value.get("stream").and_then(Value::as_bool);
    // R55/1661 号：预算软顶键透传（归一不丢键；正整数才算配置——见 budget_field）。
    let daily_token_budget = budget_field(value, "dailyTokenBudget");
    let monthly_token_budget = budget_field(value, "monthlyTokenBudget");
    let confirm_at_budget = value.get("confirmAtBudget").and_then(Value::as_bool);
    let max_in_flight = value
        .get("maxInFlight")
        .and_then(Value::as_u64)
        .filter(|v| *v >= 1);

    if let Some(encoded) = service_id.strip_prefix("custom:") {
        let name = percent_decode(encoded).unwrap_or_else(|| encoded.to_string());
        return ServiceConfigEntry {
            service: "custom".into(),
            name: Some(name),
            base_url: optional_base(),
            models,
            temperature,
            max_tokens,
            api_format,
            stream,
            daily_token_budget,
            monthly_token_budget,
            confirm_at_budget,
            max_in_flight,
        };
    }
    if service_id == "custom" {
        return ServiceConfigEntry {
            service: "custom".into(),
            name: str_field("name").filter(|s| !s.is_empty()),
            base_url: optional_base(),
            models,
            temperature,
            max_tokens,
            api_format,
            stream,
            daily_token_budget,
            monthly_token_budget,
            confirm_at_budget,
            max_in_flight,
        };
    }
    ServiceConfigEntry {
        service: service_id.to_string(),
        name: None,
        base_url: optional_base(),
        models,
        temperature,
        max_tokens,
        api_format,
        stream,
        daily_token_budget,
        monthly_token_budget,
        confirm_at_budget,
        max_in_flight,
    }
}

fn percent_decode(value: &str) -> Option<String> {
    let decoded = percent_encoding::percent_decode_str(value)
        .decode_utf8()
        .ok()?;
    Some(decoded.into_owned())
}

/// `normalizeServiceConfig`：数组形态 / 对象形态（服务 id 为键）/ 其他 → 空。
pub fn normalize_service_config(raw: Option<&Value>) -> Vec<ServiceConfigEntry> {
    normalize_service_config_pairs(raw)
        .into_iter()
        .map(|(entry, _)| entry)
        .collect()
}

/// 更新条目里两个「出现即生效」的键的原始出现信息。TS `mergeServiceConfig` 是
/// 展开语义：条目里**出现**的键覆盖旧值、没出现的保留；Rust 归一把「带了空
/// 数组 / 带了 null」折成 None，与「没带」不可分——合并时须据此区分。
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct UpdatePresence {
    /// 原始条目带了 `models` 数组（清洗后为空 = 清空模型清单）。
    pub models_array: bool,
    /// 原始条目 `temperature: null`（= 恢复默认：不带该服务的 temperature）。
    pub temperature_null: bool,
}

/// [`normalize_service_config`] 的成对形态：每个归一条目附带其原始出现信息。
pub fn normalize_service_config_pairs(
    raw: Option<&Value>,
) -> Vec<(ServiceConfigEntry, UpdatePresence)> {
    let pairs: Vec<(&Value, ServiceConfigEntry)> = match raw {
        Some(Value::Array(items)) => items
            .iter()
            .filter(|entry| entry.is_object())
            .map(|entry| (entry, ServiceConfigEntry::from_json(entry)))
            .collect(),
        Some(Value::Object(map)) => map
            .iter()
            .filter(|(_, value)| value.is_object())
            .map(|(service_id, value)| (value, normalize_service_entry(service_id, value)))
            .collect(),
        _ => Vec::new(),
    };
    pairs
        .into_iter()
        .map(|(raw, entry)| {
            let presence = UpdatePresence {
                models_array: raw.get("models").is_some_and(Value::is_array),
                temperature_null: raw.get("temperature") == Some(&Value::Null),
            };
            (entry, presence)
        })
        .collect()
}

/// `mergeServiceConfig`：updates 按 key **字段级**覆盖 existing（保持 existing
/// 首现序）。条目里出现的键覆盖、未出现的保留（TS `{...previous, ...update}`
/// 同款）。
///
/// 1666 号：此前同键整条替换——只提交预算会抹掉 baseUrl / models 等字段
///（走查实证：设日预算后 custom 服务的端点丢失，预算读面按端点主机匹配账本
/// 行随之恒 0、确认门永不触发）；界面保存服务（表单不带预算与 maxTokens 键）
/// 则抹掉手工配置的预算与 maxTokens。Node 腿一直是字段级合并，两腿对同一
/// 请求落盘结果不同。
fn merge_service_config(
    existing: Vec<ServiceConfigEntry>,
    updates: Vec<ServiceConfigEntry>,
) -> Vec<ServiceConfigEntry> {
    merge_service_config_with(
        existing,
        updates
            .into_iter()
            .map(|update| (update, UpdatePresence::default()))
            .collect(),
    )
}

/// [`merge_service_config`] 的成对形态（PUT 处理器用：带原始出现信息）。
fn merge_service_config_with(
    existing: Vec<ServiceConfigEntry>,
    updates: Vec<(ServiceConfigEntry, UpdatePresence)>,
) -> Vec<ServiceConfigEntry> {
    let mut merged: Vec<ServiceConfigEntry> = existing;
    for (update, presence) in updates {
        let key = service_config_key(&update);
        match merged.iter().position(|e| service_config_key(e) == key) {
            Some(index) => merged[index] = merged[index].clone().merged_with(update, presence),
            // 新条目：`temperature: null` 即不带该键（归一已是 None）。
            None => merged.push(update),
        }
    }
    merged
}

/// `normalizeConfigSource`：仅 "studio" 保留，其余回 "env"。
fn normalize_config_source(value: Option<&Value>) -> &'static str {
    if value == Some(&json!("studio")) {
        "studio"
    } else {
        "env"
    }
}

/// `syncTopLevelLlmMirror`：选中服务的 family/baseUrl/model 等镜像到 llm 顶层
/// （54 号备案的功能性缺口，本轮补齐）。
pub fn sync_top_level_llm_mirror(llm: &mut Map<String, Value>) {
    let Some(selected_service) = llm
        .get("service")
        .and_then(Value::as_str)
        .map(|s| s.to_string())
    else {
        return;
    };
    let services = normalize_service_config(llm.get("services"));
    let selected_entry = services
        .iter()
        .find(|entry| service_config_key(entry) == selected_service)
        .cloned()
        .or_else(|| {
            (!is_custom_service_id(&selected_service)).then(|| ServiceConfigEntry {
                service: selected_service.clone(),
                ..Default::default()
            })
        });
    let Some(entry) = selected_entry else {
        return;
    };

    let preset = resolve_service_preset(&entry.service);
    let family = resolve_service_provider_family(&entry.service).unwrap_or(ProviderFamily::Openai);
    llm.insert(
        "provider".into(),
        json!(match family {
            ProviderFamily::Openai => "openai",
            ProviderFamily::Anthropic => "anthropic",
        }),
    );
    let base_url = entry
        .base_url
        .clone()
        .or_else(|| preset.map(|p| p.base_url))
        .unwrap_or_default();
    llm.insert("baseUrl".into(), json!(base_url));

    let default_model = llm
        .get("defaultModel")
        .and_then(Value::as_str)
        .map(|m| m.trim().to_string())
        .unwrap_or_default();
    if !default_model.is_empty() {
        llm.insert("model".into(), json!(default_model));
    }
    if let Some(temperature) = entry.temperature {
        llm.insert("temperature".into(), json!(temperature));
    }
    if let Some(api_format) = &entry.api_format {
        llm.insert("apiFormat".into(), json!(api_format));
    }
    if let Some(stream) = entry.stream {
        llm.insert("stream".into(), json!(stream));
    }
}

/// `resolveConfiguredServiceBaseUrl`：inline → 预设 → custom 的 config baseUrl。
/// 自定义服务项的 apiFormat（106 号）：inkos.json services[] 中该服务项的
/// 传输协议（预设服务无 entry 级 apiFormat——None）。
pub(crate) async fn resolve_configured_service_api_format(
    root: &Path,
    service_id: &str,
) -> Option<crate::llm::providers::TransportApiFormat> {
    let config = load_raw_config(root).await?;
    let llm = config.get("llm")?;
    let services = normalize_service_config(llm.get("services"));
    services
        .iter()
        .find(|entry| service_config_key(entry) == service_id)
        .and_then(|entry| entry.api_format.as_deref())
        .and_then(|value| match value {
            "responses" => Some(crate::llm::providers::TransportApiFormat::Responses),
            "chat" => Some(crate::llm::providers::TransportApiFormat::Chat),
            _ => None,
        })
}

/// 自定义服务项的 stream 偏好（108 号）。
pub(crate) async fn resolve_configured_service_stream(
    root: &Path,
    service_id: &str,
) -> Option<bool> {
    let config = load_raw_config(root).await?;
    let llm = config.get("llm")?;
    let services = normalize_service_config(llm.get("services"));
    services
        .iter()
        .find(|entry| service_config_key(entry) == service_id)
        .and_then(|entry| entry.stream)
}

/// 服务项配置的「随机性」（界面高级参数：可选；留空 = 模型默认）。非有限值
/// 视为未配置。交互聊天按它发 temperature；未配置就不发。
pub(crate) async fn resolve_configured_service_temperature(
    root: &Path,
    service_id: &str,
) -> Option<f64> {
    let config = load_raw_config(root).await?;
    let llm = config.get("llm")?;
    let services = normalize_service_config(llm.get("services"));
    services
        .iter()
        .find(|entry| service_config_key(entry) == service_id)
        .and_then(|entry| entry.temperature)
        .filter(|temperature| temperature.is_finite())
}

pub(crate) async fn resolve_configured_service_base_url(
    root: &Path,
    service_id: &str,
    inline_base_url: Option<&str>,
) -> Option<String> {
    if let Some(inline) = inline_base_url {
        let trimmed = inline.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    if !is_custom_service_id(service_id) {
        return resolve_service_preset(service_id).map(|p| p.base_url);
    }
    let config = load_raw_config(root).await?;
    let llm = config.get("llm")?;
    let services = normalize_service_config(llm.get("services"));
    services
        .iter()
        .find(|entry| service_config_key(entry) == service_id)
        .and_then(|entry| entry.base_url.clone())
}

// ── 杂项小件 ───────────────────────────────────────────────────

/// `compareServiceListItems`：kkaiapi/openrouter/newapi/siliconcloud 优先置前
/// （其余保持原序——稳定排序）。
fn service_list_priority(service: &str) -> i32 {
    match service {
        "kkaiapi" => 0,
        "openrouter" => 1,
        "newapi" => 2,
        "siliconcloud" => 3,
        _ => 999,
    }
}

/// `/^[\x21-\x7E]+$/`：可放进 Authorization header 的非空白 ASCII。
fn is_header_safe_api_key(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|b| (0x21..=0x7E).contains(&b))
}

const NON_TEXT_MODEL_ID_PARTS: [&str; 8] = [
    "image",
    "embedding",
    "embed",
    "rerank",
    "tts",
    "speech",
    "audio",
    "moderation",
];

fn is_text_chat_model_id(model_id: &str) -> bool {
    let normalized = model_id.trim().to_lowercase();
    !normalized.is_empty()
        && !NON_TEXT_MODEL_ID_PARTS
            .iter()
            .any(|part| normalized.contains(part))
}

/// 模型列表缓存（10 分钟；`?refresh=1` 绕过）。对齐 server.ts `modelListCache`。
type ModelListCacheEntry = (Vec<Value>, Instant);
type ModelListCache = Mutex<HashMap<String, ModelListCacheEntry>>;

fn model_list_cache() -> &'static ModelListCache {
    static CACHE: OnceLock<ModelListCache> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 语言取值：默认 zh（对齐 currentProjectLanguage 的 normalize 语义——缺省/非法回 zh）。
async fn project_language(root: &Path) -> &'static str {
    let raw = load_raw_config(root).await;
    match raw
        .as_ref()
        .and_then(|c| c.get("language"))
        .and_then(Value::as_str)
    {
        Some("en") => "en",
        _ => "zh",
    }
}

fn llm_map_mut(config: &mut Value) -> &mut Map<String, Value> {
    if !config.is_object() {
        *config = json!({});
    }
    if !config.get("llm").is_some_and(Value::is_object) {
        config
            .as_object_mut()
            .expect("上方已保证对象")
            .insert("llm".into(), json!({}));
    }
    config
        .get_mut("llm")
        .and_then(Value::as_object_mut)
        .expect("上方已保证 llm 为对象")
}

fn llm_of(config: &Value) -> Map<String, Value> {
    config
        .get("llm")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

// ── GET /api/v1/services ───────────────────────────────────────

pub async fn list_services(State(runtime): State<BooksRuntime>) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let secrets = load_secrets(root).unwrap_or_default();
    let mut services: Vec<(i32, Value)> = Vec::new();

    let config = load_raw_config(root).await;
    let configured = config
        .as_ref()
        .map(|c| normalize_service_config(c.get("llm").and_then(|l| l.get("services"))))
        .unwrap_or_default();
    let configured_bank: std::collections::HashSet<String> = configured
        .iter()
        .filter(|s| s.service != "custom")
        .map(|s| s.service.clone())
        .collect();

    for ep in get_all_endpoints().iter().filter(|ep| ep.id != "custom") {
        let family = resolve_service_provider_family(&ep.id).unwrap_or(ProviderFamily::Openai);
        let preset_base = resolve_service_preset(&ep.id)
            .map(|p| p.base_url)
            .unwrap_or_else(|| ep.base_url.clone());
        let family_str = match family {
            ProviderFamily::Openai => "openai",
            ProviderFamily::Anthropic => "anthropic",
        };
        let api_key_optional = is_api_key_optional_for_endpoint(family_str, Some(&preset_base));
        let connected = secrets
            .services
            .get(&ep.id)
            .map(|s| !s.api_key.is_empty())
            .unwrap_or(false)
            || (api_key_optional && configured_bank.contains(&ep.id));
        services.push((
            service_list_priority(&ep.id),
            json!({
                "service": ep.id,
                "label": ep.label,
                "group": ep.group,
                "apiKeyOptional": api_key_optional,
                "connected": connected,
            }),
        ));
    }

    // custom 服务追加（inkos.json 里的 custom 条目）
    for svc in &configured {
        if svc.service == "custom" {
            let secret_key = service_config_key(svc);
            let api_key_optional =
                is_api_key_optional_for_endpoint("openai", svc.base_url.as_deref());
            let connected = secrets
                .services
                .get(&secret_key)
                .map(|s| !s.api_key.is_empty())
                .unwrap_or(false)
                || api_key_optional;
            services.push((
                999,
                json!({
                    "service": secret_key,
                    "label": svc.name.clone().unwrap_or_else(|| "Custom".into()),
                    "apiKeyOptional": api_key_optional,
                    "connected": connected,
                }),
            ));
        }
    }

    // 稳定排序：优先级组在前（同优先级保持插入序）
    services.sort_by_key(|(priority, _)| *priority);
    let list: Vec<Value> = services.into_iter().map(|(_, item)| item).collect();
    (StatusCode::OK, Json(json!({ "services": list })))
}

// ── GET /api/v1/services/config ────────────────────────────────

pub async fn get_services_config(State(runtime): State<BooksRuntime>) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let config = load_raw_config(root).await.unwrap_or(json!({}));
    let llm = llm_of(&config);
    let services: Vec<Value> = normalize_service_config(llm.get("services"))
        .iter()
        .map(|e| e.to_json())
        .collect();
    let env_config = read_env_config_status(root).await;
    (
        StatusCode::OK,
        Json(json!({
            "services": services,
            "service": llm.get("service").and_then(Value::as_str),
            "defaultModel": llm.get("defaultModel"),
            "configSource": "studio",
            "storedConfigSource": normalize_config_source(llm.get("configSource")),
            "envConfig": env_config,
        })),
    )
}

// ── R55/1661 号：用量预算状态 ────────────────────────────────────

/// GET /api/v1/usage/budget-status——services 预算键 + usage 账本 →
/// per-service {daily, monthly, ratio, level, confirmRequired}（缺省只列
/// 配置了预算的服务；dayKey=ts 前 10 位 UTC——R51 消费端口径）。
///
/// R80/1755 号：可选 `?includeUnbudgeted=true`（严格布尔字面——缺省/其他值
/// 恒 false，1752 includeChineseChecks 同款语义）展开为全部条目 + 纯账本行
/// 服务（配置无键但有账本行的已删服务/直连写，按 serviceKey 码点序追加），
/// 无预算行 budget=None（level=ok/ratio=0/不确认）。缺省路径响应字节零
/// 变化——账本面板（ServiceDetailPage 用量节）是唯一消费方。
pub async fn get_usage_budget_status(
    State(runtime): State<BooksRuntime>,
    Query(query): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    // 严格布尔：仅字面 "true" 启用（大小写敏感；"True"/"1"/其他=缺省 false）。
    let include_unbudgeted = query.get("includeUnbudgeted").map(String::as_str) == Some("true");
    let root = runtime.state.project_root();
    let config = load_raw_config(root).await.unwrap_or(json!({}));
    let llm = llm_of(&config);
    let entries = normalize_service_config(llm.get("services"));
    // 1666 号：账本读不出来（权限/IO）如实报错——当作「空账本 = 0 用量」会让
    // 预算告警与确认门静默失效（TS 腿同款：loadUsageLedger 上抛 → 500）。
    let rows = match crate::utils::usage_ledger::load_usage_ledger(&root.to_string_lossy()).await {
        Ok(rows) => rows,
        Err(error) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": format!("failed to read usage ledger: {error}") })),
            );
        }
    };
    let today_key_full = crate::utils::utc_time::utc_now_iso();
    let today_key = today_key_full.get(..10).unwrap_or("").to_string();
    let projection = crate::utils::usage_ledger::usage_projection(
        &rows,
        |row| row.ts.get(..10).unwrap_or("").to_string(),
        &today_key,
    );
    let empty = crate::utils::usage_ledger::ServiceUsage {
        daily: 0,
        monthly: 0,
        total: 0,
        prompt_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
    };
    let mut statuses: Vec<Value> = Vec::new();
    // 配置匹配过的键集（includeUnbudgeted 时用于识别「纯账本行服务」）。
    let mut matched_keys: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    for entry in entries.iter() {
        let has_budget = entry.daily_token_budget.is_some() || entry.monthly_token_budget.is_some();
        if has_budget || include_unbudgeted {
            let key = service_config_key(entry);
            // 匹配键：条目 key 精确 → baseUrl host（chat 写点 serviceKey 同函数——
            // 1666 号：读写共用 service_host_of，不含端口）。
            let host = entry
                .base_url
                .as_deref()
                .map(crate::utils::usage_ledger::service_host_of);
            let usage = projection
                .get(&key)
                .cloned()
                .or_else(|| host.as_ref().and_then(|h| projection.get(h).cloned()))
                .unwrap_or_else(|| empty.clone());
            let budget = has_budget.then(|| crate::utils::usage_ledger::ServiceBudget {
                daily_token_budget: entry.daily_token_budget,
                monthly_token_budget: entry.monthly_token_budget,
                confirm_at_budget: entry.confirm_at_budget.unwrap_or(true),
            });
            let status = crate::utils::usage_ledger::budget_status(&key, &usage, budget.as_ref());
            matched_keys.insert(key.clone());
            if let Some(host) = host.as_ref() {
                matched_keys.insert(host.clone());
            }
            statuses.push(json!({
                "serviceKey": status.service_key,
                "daily": status.daily,
                "monthly": status.monthly,
                "ratio": status.ratio,
                "level": match status.level {
                    crate::utils::usage_ledger::BudgetLevel::Ok => "ok",
                    crate::utils::usage_ledger::BudgetLevel::Warn => "warn",
                    crate::utils::usage_ledger::BudgetLevel::Over => "over",
                },
                "confirmRequired": status.confirm_required,
                // R80/1753 号：缓存命中面（旧行缺列按 0 读；命中率 =
                // cacheRead/prompt，两家口径见 cache_hit_ratio 注释）。
                "promptTokens": usage.prompt_tokens,
                "cacheReadTokens": usage.cache_read_tokens,
                "cacheWriteTokens": usage.cache_write_tokens,
                "cacheHitRatio": crate::utils::usage_ledger::cache_hit_ratio(
                    usage.prompt_tokens,
                    usage.cache_read_tokens,
                ),
            }));
        }
    }
    if include_unbudgeted {
        // 纯账本行服务（配置枚举与 host 匹配都未命中）：无预算（budget=None）
        // → ok/0/不确认；按 serviceKey 字节序追加（HashMap 迭代无序，确定性
        // 排序与 TS compareByCodePoint 码点序对齐——ASCII 段两者一致）。
        let mut ledger_only_keys: Vec<&String> = projection
            .keys()
            .filter(|key| !matched_keys.contains(*key))
            .collect();
        ledger_only_keys.sort();
        for key in ledger_only_keys {
            let usage = projection.get(key).unwrap_or(&empty);
            let status = crate::utils::usage_ledger::budget_status(key, usage, None);
            statuses.push(json!({
                "serviceKey": status.service_key,
                "daily": status.daily,
                "monthly": status.monthly,
                "ratio": status.ratio,
                "level": match status.level {
                    crate::utils::usage_ledger::BudgetLevel::Ok => "ok",
                    crate::utils::usage_ledger::BudgetLevel::Warn => "warn",
                    crate::utils::usage_ledger::BudgetLevel::Over => "over",
                },
                "confirmRequired": status.confirm_required,
                "promptTokens": usage.prompt_tokens,
                "cacheReadTokens": usage.cache_read_tokens,
                "cacheWriteTokens": usage.cache_write_tokens,
                "cacheHitRatio": crate::utils::usage_ledger::cache_hit_ratio(
                    usage.prompt_tokens,
                    usage.cache_read_tokens,
                ),
            }));
        }
    }
    (
        StatusCode::OK,
        Json(json!({ "statuses": statuses, "todayKey": today_key })),
    )
}

/// `readEnvConfigStatus`：project / global 双层摘要。
async fn read_env_config_status(root: &Path) -> Value {
    let project = read_env_config_values(&root.join(".env")).await;
    let global = match global_env_path() {
        Some(path) => read_env_config_values(&path).await,
        None => crate::utils::llm_env::EnvConfigValues::default(),
    };
    let to_summary = |v: &crate::utils::llm_env::EnvConfigValues| {
        json!({
            "detected": v.detected,
            "provider": v.provider,
            "service": v.service,
            "baseUrl": v.base_url,
            "model": v.model,
            "hasApiKey": v.has_api_key,
        })
    };
    let effective_source: Value = if project.detected {
        json!("project")
    } else if global.detected {
        json!("global")
    } else {
        Value::Null
    };
    json!({
        "project": to_summary(&project),
        "global": to_summary(&global),
        "effectiveSource": effective_source,
        "runtimeUsesEnv": false,
    })
}

// ── POST /api/v1/services/config/import-env ────────────────────

pub async fn import_env_config(State(runtime): State<BooksRuntime>) -> impl IntoResponse {
    let root = runtime.state.project_root();
    // project 优先 global（readEffectiveEnvConfigValues）
    let project = read_env_config_values(&root.join(".env")).await;
    let (source, env) = if project.detected {
        ("project", project)
    } else {
        match global_env_path() {
            Some(path) => {
                let global = read_env_config_values(&path).await;
                if global.detected {
                    ("global", global)
                } else {
                    ("", crate::utils::llm_env::EnvConfigValues::default())
                }
            }
            None => ("", crate::utils::llm_env::EnvConfigValues::default()),
        }
    };
    let language = project_language(root).await;
    let no_env_message = match language {
        "en" => "No importable LLM environment variable configuration was detected, or INKOS_LLM_API_KEY is missing.",
        _ => "未检测到可导入的 LLM 环境变量配置，或缺少 INKOS_LLM_API_KEY。",
    };
    let api_key = match env.api_key.as_deref() {
        Some(key) if !key.is_empty() => key.to_string(),
        _ => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": no_env_message })),
            )
        }
    };

    // 配置文件状态契约：读不出来就不写——文件缺失按空配置新建；已存在却读不出
    // 或无法解析则拒绝（此前 `unwrap_or(json!({}))` 把损坏的 inkos.json 当空配置，
    // 随后整文件被覆盖）。
    let mut config = match load_raw_config_for_update(root).await {
        Ok(config) => config,
        Err(reason) => return config_refused(reason),
    };
    let mut existing = Vec::new();
    if let Some(llm) = config.get("llm") {
        existing = normalize_service_config(llm.get("services"));
    }
    let explicit_service = env
        .service
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let guessed = env.base_url.as_deref().map(guess_service_from_base_url);
    let service = explicit_service.or(guessed).unwrap_or("custom").to_string();

    let entry = if service == "custom" {
        ServiceConfigEntry {
            service: "custom".into(),
            name: Some("Env LLM".into()),
            base_url: env.base_url.clone().filter(|s| !s.is_empty()),
            ..Default::default()
        }
    } else {
        ServiceConfigEntry {
            service: service.clone(),
            ..Default::default()
        }
    };
    let service_key = service_config_key(&entry);

    let llm = llm_map_mut(&mut config);
    let merged = merge_service_config(existing, vec![entry]);
    llm.insert(
        "services".into(),
        json!(merged.iter().map(|e| e.to_json()).collect::<Vec<_>>()),
    );
    llm.insert("service".into(), json!(service_key));
    llm.insert("configSource".into(), json!("studio"));
    if let Some(model) = &env.model {
        llm.insert("defaultModel".into(), json!(model));
    }
    sync_top_level_llm_mirror(llm);

    let mut secrets = load_secrets(root).unwrap_or_default();
    secrets.services.insert(
        service_key.clone(),
        crate::llm::secrets::ServiceSecret { api_key },
    );
    let _ = save_secrets(root, &secrets);
    if !save_raw_config(root, &config).await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "failed to save inkos.json" })),
        );
    }

    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "source": source,
            "service": service_key,
            "defaultModel": env.model,
        })),
    )
}

// ── PUT /api/v1/services/config ────────────────────────────────

pub async fn put_services_config(
    State(runtime): State<BooksRuntime>,
    body: Bytes,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let payload: Value = match serde_json::from_slice(&body) {
        Ok(payload) => payload,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid JSON body" })),
            )
        }
    };
    // 配置文件状态契约：读不出来就不写——文件缺失按空配置新建；已存在却读不出
    // 或无法解析则拒绝（此前 `unwrap_or(json!({}))` 把损坏的 inkos.json 当空配置，
    // 随后整文件被覆盖）。
    let mut config = match load_raw_config_for_update(root).await {
        Ok(config) => config,
        Err(reason) => return config_refused(reason),
    };
    let language = project_language(root).await;

    let llm = llm_map_mut(&mut config);
    if let Some(incoming) = payload.get("services") {
        let existing = normalize_service_config(llm.get("services"));
        let updates = normalize_service_config_pairs(Some(incoming));
        // 1666 号：`temperature: null` = 恢复默认——该服务的 temperature 删除；
        // 被重置的是选中服务（请求指定，否则现有）时顶层 llm.temperature 一并
        // 删除（TS PUT 处理器同款；此前 Rust 靠整条替换碰巧丢掉 temperature，
        // 连同其它字段一起）。
        let selected = payload
            .get("service")
            .and_then(Value::as_str)
            .or_else(|| llm.get("service").and_then(Value::as_str));
        let resets_selected = updates.iter().any(|(update, presence)| {
            presence.temperature_null
                && selected.is_some_and(|selected| service_config_key(update) == selected)
        });
        let merged = merge_service_config_with(existing, updates);
        llm.insert(
            "services".into(),
            json!(merged.iter().map(|e| e.to_json()).collect::<Vec<_>>()),
        );
        if resets_selected {
            llm.remove("temperature");
        }
    }
    if let Some(default_model) = payload.get("defaultModel") {
        llm.insert("defaultModel".into(), default_model.clone());
    }
    if payload.get("configSource") == Some(&json!("env")) {
        let message = match language {
            "en" => "The Studio runtime does not support switching to env; env only acts as an override layer in the CLI/daemon/deployment runtimes.",
            _ => "Studio 运行时不支持切换到 env；env 只在 CLI/daemon/部署运行时作为覆盖层使用。",
        };
        // TS 在此分支直接 return（services/defaultModel 的内存修改不落盘）
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": message })));
    }
    if let Some(config_source) = payload.get("configSource") {
        llm.insert(
            "configSource".into(),
            json!(normalize_config_source(Some(config_source))),
        );
    }
    if let Some(service) = payload.get("service") {
        llm.insert("service".into(), service.clone());
    }
    sync_top_level_llm_mirror(llm);
    if !save_raw_config(root, &config).await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "failed to save inkos.json" })),
        );
    }
    (StatusCode::OK, Json(json!({ "ok": true })))
}

// ── DELETE /api/v1/services/:service ───────────────────────────

pub async fn delete_service(
    State(runtime): State<BooksRuntime>,
    AxumPath(service): AxumPath<String>,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    // 配置文件状态契约：读不出来就不写——文件缺失按空配置新建；已存在却读不出
    // 或无法解析则拒绝（此前 `unwrap_or(json!({}))` 把损坏的 inkos.json 当空配置，
    // 随后整文件被覆盖）。
    let mut config = match load_raw_config_for_update(root).await {
        Ok(config) => config,
        Err(reason) => return config_refused(reason),
    };
    let llm = llm_map_mut(&mut config);
    let existing = normalize_service_config(llm.get("services"));
    let next: Vec<ServiceConfigEntry> = existing
        .into_iter()
        .filter(|entry| service_config_key(entry) != service)
        .collect();
    llm.insert(
        "services".into(),
        json!(next.iter().map(|e| e.to_json()).collect::<Vec<_>>()),
    );
    if llm.get("service").and_then(Value::as_str) == Some(service.as_str()) {
        llm.remove("service");
        llm.remove("defaultModel");
    }
    // 落盘失败必须报错并停在这里：此前 `let _ =` 吞掉写失败照样回 200，还接着
    // 把该服务的密钥从 secrets.json 删掉——配置里服务还在、密钥没了（同文件其余
    // 写入点都检查结果，只此一处漏了；Node 腿写失败即 500、密钥不动）。
    if !save_raw_config(root, &config).await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "failed to save inkos.json" })),
        );
    }

    let mut secrets = load_secrets(root).unwrap_or_default();
    secrets.services.remove(&service);
    let _ = save_secrets(root, &secrets);
    model_list_cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clear();
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "service": service })),
    )
}

// ── POST /api/v1/services/:service/test ────────────────────────

pub async fn test_service(
    State(runtime): State<BooksRuntime>,
    AxumPath(service): AxumPath<String>,
    body: Bytes,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let payload: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let api_key = payload
        .get("apiKey")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let inline_base_url = payload.get("baseUrl").and_then(Value::as_str);
    // preferred 缺省 = None（TS undefined → 无偏好计划 [chat, responses]）。
    let preferred_api_format = payload
        .get("apiFormat")
        .and_then(Value::as_str)
        .and_then(|value| match value {
            "responses" => Some(crate::llm::providers::TransportApiFormat::Responses),
            "chat" => Some(crate::llm::providers::TransportApiFormat::Chat),
            _ => None,
        });
    let preferred_stream = payload
        .get("stream")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let language = project_language(root).await;

    let Some(resolved_base_url) =
        resolve_configured_service_base_url(root, &service, inline_base_url).await
    else {
        let message = match language {
            "en" => format!("Unknown service: {service}"),
            _ => format!("未知服务商: {service}"),
        };
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": message })),
        );
    };

    let base_service = if is_custom_service_id(&service) {
        "custom"
    } else {
        service.as_str()
    };
    let family = resolve_service_provider_family(base_service).unwrap_or(ProviderFamily::Openai);
    let family_str = match family {
        ProviderFamily::Openai => "openai",
        ProviderFamily::Anthropic => "anthropic",
    };
    let api_key_optional = is_api_key_optional_for_endpoint(family_str, Some(&resolved_base_url));
    if api_key.trim().is_empty() && !api_key_optional {
        let message = match language {
            "en" => "API Key must not be empty",
            _ => "API Key 不能为空",
        };
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": message })),
        );
    }

    // probe 主路径：live /models → 非空即成功（chatCompletion 深链探测暂缓，见偏差备案）
    let probed = probe_models_from_upstream(&resolved_base_url, api_key.trim(), 10_000).await;
    let endpoint = get_endpoint(base_service);
    let preset = resolve_service_preset(base_service);
    let discovered: Vec<Value> = probed
        .iter()
        .map(|m| json!({ "id": m.id, "name": m.name }))
        .collect();
    let connection_failed = match language {
        "en" => "Connection failed",
        _ => "连接失败",
    };

    if !discovered.is_empty() {
        let selected = probed
            .iter()
            .find(|m| is_text_chat_model_id(&m.id))
            .or_else(|| probed.first())
            .map(|m| m.id.clone());
        let Some(selected_model) = selected.filter(|m| is_text_chat_model_id(m)) else {
            let message = match language {
                "en" => "The model list is reachable, but no model usable for text chat was found.",
                _ => "模型列表可访问，但没有发现可用于文本对话的模型。",
            };
            let probe = json!({ "ok": false, "models": discovered.len(), "error": message });
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "ok": false, "error": message, "probe": probe, "chat": null })),
            );
        };
        let models: Vec<String> = probed.iter().map(|m| m.id.clone()).collect();
        let probe = json!({ "ok": true, "models": models.len() });
        return (
            StatusCode::OK,
            Json(json!({
                "ok": true,
                "modelCount": models.len(),
                "models": models,
                "selectedModel": selected_model,
                "detected": {
                    "apiFormat": transport_api_format_str(preferred_api_format.unwrap_or(crate::llm::providers::TransportApiFormat::Chat)),
                    "stream": preferred_stream,
                    "baseUrl": resolved_base_url,
                    "modelsSource": "api",
                },
                "probe": probe,
                "chat": null,
            })),
        );
    }

    // live 列表不可达：aggregator 组信任静态 bank（shouldTrustStaticModels...）
    let trust_static = endpoint
        .map(|ep| ep.group == Some(crate::llm::providers::EndpointGroup::Aggregator))
        .unwrap_or(false);
    if trust_static {
        let models: Vec<Value> = endpoint
            .map(|ep| {
                ep.models
                    .iter()
                    .filter(|m| m.enabled != Some(false))
                    .filter(|m| is_text_chat_model_id(&m.id))
                    .map(|m| json!({ "id": m.id, "name": m.id }))
                    .collect()
            })
            .unwrap_or_default();
        if models.is_empty() && preset.is_some() {
            // legacy knownModels fallback（fallbackTextModelsForEndpoint 第二层）
        }
        let selected = endpoint
            .and_then(|ep| ep.check_model.clone())
            .filter(|check| models.iter().any(|m| m["id"] == json!(check)))
            .or_else(|| {
                models
                    .first()
                    .and_then(|m| m["id"].as_str().map(|s| s.to_string()))
            });
        if let Some(selected_model) = selected {
            let probe = json!({ "ok": true, "models": models.len() });
            return (
                StatusCode::OK,
                Json(json!({
                    "ok": true,
                    "modelCount": models.len(),
                    "models": models,
                    "selectedModel": selected_model,
                    "detected": {
                        "apiFormat": transport_api_format_str(preferred_api_format.unwrap_or(crate::llm::providers::TransportApiFormat::Chat)),
                        "stream": preferred_stream,
                        "baseUrl": resolved_base_url,
                        "modelsSource": "fallback",
                    },
                    "probe": probe,
                    "chat": null,
                })),
            );
        }
    }

    // ── 深链（96 号）：模型候选 × 协议计划 → 最小 chat 探测。 ──
    // 候选 = preferred + discovered 前 2（TS test 路径 useCustomFallbacks=false
    // 且 includeGenericFallbacks=false）。
    // 候选构造（120 号对跑勘误——TS buildModelCandidates 逐字）：/test 不消费
    // payload.model；serviceFirst = endpoint.checkModel ?? preset.knownModels[0]
    // ?? endpoint.models 首个启用；配置命中（config service == 被测服务）补
    // defaultModel ?? model；discovered 前 2（useEndpointCheckModel 时不带）。
    let mut candidates: Vec<String> = Vec::new();
    let mut push_candidate = |value: Option<&str>| {
        if let Some(value) = value.map(str::trim).filter(|v| !v.is_empty()) {
            if !candidates.iter().any(|c| c == value) {
                candidates.push(value.to_string());
            }
        }
    };
    let service_first_model: Option<String> = endpoint
        .and_then(|ep| ep.check_model.clone())
        .or_else(|| {
            preset
                .as_ref()
                .and_then(|preset| preset.known_models.first().map(|id| id.to_string()))
        })
        .or_else(|| {
            endpoint.and_then(|ep| {
                ep.models
                    .iter()
                    .filter(|model| model.enabled != Some(false))
                    .map(|model| model.id.clone())
                    .next()
            })
        });
    let use_endpoint_check_model = !is_custom_service_id(&service)
        && discovered.is_empty()
        && endpoint.and_then(|ep| ep.check_model.as_deref()).is_some();
    push_candidate(service_first_model.as_deref());
    if !use_endpoint_check_model {
        if let Some(config) = crate::server::project_config_routes::load_raw_config(root).await {
            let llm = config.get("llm");
            let config_service = llm
                .and_then(|llm| llm.get("service"))
                .and_then(Value::as_str)
                .map(str::to_string);
            if config_service.as_deref() == Some(service.as_str()) {
                let config_model = llm
                    .and_then(|llm| {
                        llm.get("defaultModel")
                            .or_else(|| llm.get("model"))
                            .and_then(Value::as_str)
                    })
                    .map(str::to_string);
                push_candidate(config_model.as_deref());
            }
        }
        for model in probed.iter().take(2) {
            push_candidate(Some(&model.id));
        }
    }
    if candidates.is_empty() {
        let message = match language {
            "en" => "Could not determine a model automatically. Fill in an available model first, or provide a service endpoint that supports /models.",
            _ => "无法自动确定模型，请先填写可用模型或提供支持 /models 的服务端点。",
        };
        let probe = json!({ "ok": false, "models": 0, "error": connection_failed });
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": message, "probe": probe, "chat": null })),
        );
    }

    // 计划（106 号 buildProbePlans TS 逐字）：preferred 有值 → preferred×
    // (stream??false) +（stream 时）preferred×false；无偏好 → [chat 非流式,
    // responses 非流式]（96 号"一律 chat 探测"备案闭合）。
    let plans = build_probe_plans(preferred_api_format, Some(preferred_stream));

    let label = endpoint
        .map(|ep| ep.label.clone())
        .or_else(|| preset.as_ref().map(|p| p.label.clone()));
    let mut last_error = String::new();
    for model in &candidates {
        for (plan_api_format, stream) in &plans {
            match minimal_chat_probe(
                &resolved_base_url,
                api_key.trim(),
                model,
                *stream,
                *plan_api_format,
            )
            .await
            {
                Ok(_content) => {
                    // TS：live 清单空 → 静态回退清单（endpoint.models/knownModels）。
                    let (models, models_source): (Vec<Value>, &str) = if discovered.is_empty() {
                        (
                            fallback_text_models(base_service)
                                .into_iter()
                                .map(|id| json!({ "id": id, "name": id }))
                                .collect(),
                            "fallback",
                        )
                    } else {
                        (discovered.clone(), "api")
                    };
                    let probe = json!({ "ok": true, "models": models.len() });
                    return (
                        StatusCode::OK,
                        Json(json!({
                            "ok": true,
                            "modelCount": models.len(),
                            "models": models,
                            "selectedModel": model,
                            "detected": {
                                "apiFormat": transport_api_format_str(*plan_api_format),
                                "stream": stream,
                                "baseUrl": resolved_base_url,
                                "modelsSource": models_source,
                            },
                            "probe": probe,
                            "chat": null,
                        })),
                    );
                }
                Err(error) => {
                    last_error = format_service_probe_error(&FormatProbeErrorArgs {
                        service: base_service,
                        label: label.as_deref(),
                        base_url: &resolved_base_url,
                        model,
                        api_format: transport_api_format_str(*plan_api_format),
                        stream: Some(*stream),
                        error: &error,
                        language,
                    });
                }
            }
        }
    }
    let probe = json!({ "ok": false, "models": 0, "error": connection_failed });
    (
        StatusCode::BAD_REQUEST,
        Json(json!({ "ok": false, "error": last_error, "probe": probe, "chat": null })),
    )
}

/// 深链最小 chat 探测（TS `chatCompletion` "Reply with OK only."，maxTokens
/// 16，无重试，SERVICE_CHAT_PROBE_TIMEOUT_MS=8s）。返回响应文本；**空响应
/// 判失败**（doctor 回退语义：首传输空 → 回退下一计划）。99 号提 pub(crate)
/// 供 doctor 复用。
/// `fallbackTextModelsForEndpoint`（TS 逐字）：endpoint.models（enabled≠false
/// 且文本模型）优先，否则 preset.knownModels——/models 不可达时的静态回退清单。
fn fallback_text_models(service_id: &str) -> Vec<String> {
    let endpoint_models: Vec<String> = get_all_endpoints()
        .iter()
        .find(|ep| ep.id == service_id)
        .map(|ep| {
            ep.models
                .iter()
                .filter(|model| model.enabled != Some(false))
                .filter(|model| is_text_chat_model_id(&model.id))
                .map(|model| model.id.clone())
                .collect()
        })
        .unwrap_or_default();
    if !endpoint_models.is_empty() {
        return endpoint_models;
    }
    resolve_service_preset(service_id)
        .map(|preset| {
            preset
                .known_models
                .iter()
                .map(|id| id.to_string())
                .collect()
        })
        .unwrap_or_default()
}

fn transport_api_format_str(api_format: crate::llm::providers::TransportApiFormat) -> &'static str {
    match api_format {
        crate::llm::providers::TransportApiFormat::Chat => "chat",
        crate::llm::providers::TransportApiFormat::Responses => "responses",
    }
}

/// `buildProbePlans`（TS 逐字，106 号）：preferred 有值 → [preferred ×
/// (stream??false)] +（stream 时）[preferred × false]；无偏好 →
/// [chat 非流式, responses 非流式]。去重保序。
pub(crate) fn build_probe_plans(
    preferred_api_format: Option<crate::llm::providers::TransportApiFormat>,
    preferred_stream: Option<bool>,
) -> Vec<(crate::llm::providers::TransportApiFormat, bool)> {
    use crate::llm::providers::TransportApiFormat;
    let mut plans: Vec<(TransportApiFormat, bool)> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let push = |api_format: TransportApiFormat,
                stream: bool,
                plans: &mut Vec<_>,
                seen: &mut std::collections::HashSet<(TransportApiFormat, bool)>| {
        if seen.insert((api_format, stream)) {
            plans.push((api_format, stream));
        }
    };
    match preferred_api_format {
        Some(api_format) => {
            push(
                api_format,
                preferred_stream.unwrap_or(false),
                &mut plans,
                &mut seen,
            );
            if preferred_stream == Some(true) {
                push(api_format, false, &mut plans, &mut seen);
            }
        }
        None => {
            push(TransportApiFormat::Chat, false, &mut plans, &mut seen);
            push(TransportApiFormat::Responses, false, &mut plans, &mut seen);
        }
    }
    plans
}

pub(crate) async fn minimal_chat_probe(
    base_url: &str,
    api_key: &str,
    model: &str,
    stream: bool,
    api_format: crate::llm::providers::TransportApiFormat,
) -> Result<String, String> {
    use crate::llm::streaming_client::{ChatCompletionParams, StreamingChatClient};
    let client =
        StreamingChatClient::new(base_url.to_string(), api_key.to_string(), HashMap::new());
    let message = crate::llm::provider::LLMMessage {
        role: crate::llm::provider::LLMRole::User,
        content: "Reply with OK only.".to_string(),
        tool_calls: None,
        tool_call_id: None,
    };
    let params = ChatCompletionParams {
        model,
        messages: std::slice::from_ref(&message),
        temperature: Some(0.7),
        max_tokens: 16,
        stream,
        api_format,
        extra: None,
        tools: None,
        images: None,
        progress: None,
        // 探测面走管线面默认；外层 8s 探测窗仍为主导界限（快通快败）。
        deadline: crate::llm::streaming_client::StreamDeadlineSpec::PIPELINE,
        trajectory: None,
    };
    let attempt = client.stream_chat(&params);
    match tokio::time::timeout(std::time::Duration::from_millis(8_000), attempt).await {
        Ok(Ok(completion)) if !completion.content.trim().is_empty() => Ok(completion.content),
        Ok(Ok(_)) => Err("probe returned an empty response".to_string()),
        Ok(Err(error)) => Err(error.to_string()),
        Err(_) => Err("service connection test timed out".to_string()),
    }
}

/// `formatServiceProbeError` 入参。
struct FormatProbeErrorArgs<'a> {
    service: &'a str,
    label: Option<&'a str>,
    base_url: &'a str,
    model: &'a str,
    api_format: &'a str,
    stream: Option<bool>,
    error: &'a str,
    language: &'a str,
}

/// `formatServiceProbeError`（96 号逐字）：google 四步清单 / moonshot·kimi
/// kimi-k2.x 提示 / 通用四项 + 上下文块（服务商/测试模型/协议/Base URL）+
/// 上游详情前缀（剥 baseUrl 尾注）。
fn format_service_probe_error(args: &FormatProbeErrorArgs<'_>) -> String {
    let en = args.language == "en";
    let pick = |zh: &str, en_text: &str| {
        if en {
            en_text.to_string()
        } else {
            zh.to_string()
        }
    };
    static BASEURL_TAIL_RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let tail_re = BASEURL_TAIL_RE.get_or_init(|| {
        regex::Regex::new(
            r"(?m)
\s*\(baseUrl:[\s\S]*?\)$",
        )
        .unwrap()
    });
    let raw_detail = tail_re
        .replace_all(args.error.trim(), "")
        .trim()
        .to_string();
    // 1006 号：provider.ts 诊断块 EN 基准化后解析标记转「Upstream details: 」，
    // 保留 zh 旧标记识别（旧快照/旧日志数据兼容）。
    let upstream_detail =
        if raw_detail.contains("Upstream details: ") || raw_detail.contains("上游详情：") {
            raw_detail.clone()
        } else {
            String::new()
        };

    let protocol = if args.api_format == "responses" {
        "Responses"
    } else {
        "Chat / Completions"
    };
    let stream_suffix = match args.stream {
        Some(stream) => pick(
            &format!("，{}", if stream { "流式" } else { "非流式" }),
            &format!(", {}", if stream { "streaming" } else { "non-streaming" }),
        ),
        None => String::new(),
    };
    let display_label = args.label.unwrap_or(args.service);
    let context = [
        pick(
            &format!("服务商：{display_label}"),
            &format!("Service: {display_label}"),
        ),
        pick(
            &format!("测试模型：{}", args.model),
            &format!("Test model: {}", args.model),
        ),
        pick(
            &format!("协议：{protocol}{stream_suffix}"),
            &format!("Protocol: {protocol}{stream_suffix}"),
        ),
        pick(
            &format!("Base URL：{}", args.base_url),
            &format!("Base URL: {}", args.base_url),
        ),
    ]
    .join(
        "
",
    );
    let upstream_prefix = |detail: &str| {
        pick(
            &format!(
                "
上游返回：{detail}"
            ),
            &format!(
                "
Upstream response: {detail}"
            ),
        )
    };

    if args.service == "google" {
        let mut lines = vec![
            pick("Google Gemini 测试连接失败。", "Google Gemini connection test failed."),
            context,
            String::new(),
            pick("请优先检查：", "Check these first:"),
            pick(
                "1. API Key 是否来自 Google AI Studio 的 Gemini API key，而不是 OAuth、Vertex AI 或其它 Google 服务凭据。",
                "1. The API Key is a Gemini API key from Google AI Studio, not an OAuth, Vertex AI, or other Google service credential.",
            ),
            pick(
                "2. 该 key 所属项目是否已启用 Gemini API，并且没有被限制到其它 API、来源或服务。",
                "2. The key's project has the Gemini API enabled and is not restricted to other APIs, origins, or services.",
            ),
            pick(
                "3. 当前地区/账号是否允许访问 Gemini API。",
                "3. Your region/account is allowed to access the Gemini API.",
            ),
            pick(
                "4. 如果 key 曾经泄露，请在 AI Studio 重新生成后再保存。",
                "4. If the key was ever leaked, regenerate it in AI Studio before saving.",
            ),
        ];
        if !upstream_detail.is_empty() {
            lines.push(upstream_prefix(&upstream_detail));
        }
        return lines.join(
            "
",
        );
    }

    if args.service == "moonshot" || args.service == "kimiCodingPlan" || args.service == "kimicode"
    {
        let mut lines = vec![
            pick(&format!("{display_label} 测试连接失败。"), &format!("{display_label} connection test failed.")),
            context,
            String::new(),
            pick(
                "请优先检查模型是否可用，以及 kimi-k2.x 这类模型是否需要 temperature=1。",
                "Check first whether the model is available, and whether models like kimi-k2.x require temperature=1.",
            ),
        ];
        if !upstream_detail.is_empty() {
            lines.push(upstream_prefix(&upstream_detail));
        }
        return lines.join(
            "
",
        );
    }

    let mut lines = vec![
        pick(&format!("{display_label} 测试连接失败。"), &format!("{display_label} connection test failed.")),
        context,
        String::new(),
        pick(
            "请检查 API Key、模型可用性、账号额度，以及协议类型是否匹配该服务商。",
            "Check the API Key, model availability, account quota, and whether the protocol type matches this service.",
        ),
    ];
    if !upstream_detail.is_empty() {
        lines.push(upstream_prefix(&upstream_detail));
    }
    lines.join(
        "
",
    )
}

// ── PUT / GET /api/v1/services/:service/secret ─────────────────

pub async fn put_service_secret(
    State(runtime): State<BooksRuntime>,
    AxumPath(service): AxumPath<String>,
    body: Bytes,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let payload: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let language = project_language(root).await;
    let api_key = payload.get("apiKey").and_then(Value::as_str).unwrap_or("");
    let trimmed = api_key.trim();

    let mut secrets = load_secrets(root).unwrap_or_default();
    if !trimmed.is_empty() {
        if !is_header_safe_api_key(trimmed) {
            let message = match language {
                "en" => "API Key may only contain non-whitespace ASCII characters that fit in an HTTP Authorization header; do not paste connection failure hints or diagnostic text.",
                _ => "API Key 只能包含可放进 HTTP Authorization header 的非空白 ASCII 字符；请不要粘贴连接失败提示或诊断文本。",
            };
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "ok": false, "error": message })),
            );
        }
        secrets.services.insert(
            service,
            crate::llm::secrets::ServiceSecret {
                api_key: trimmed.to_string(),
            },
        );
    } else {
        secrets.services.remove(&service);
    }
    if save_secrets(root, &secrets).is_err() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "error": "failed to save secrets" })),
        );
    }
    (StatusCode::OK, Json(json!({ "ok": true })))
}

pub async fn get_service_secret(
    State(runtime): State<BooksRuntime>,
    AxumPath(service): AxumPath<String>,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let secrets = load_secrets(root).unwrap_or_default();
    let api_key = secrets
        .services
        .get(&service)
        .map(|s| s.api_key.clone())
        .unwrap_or_default();
    (StatusCode::OK, Json(json!({ "apiKey": api_key })))
}

// ── GET /api/v1/services/models ────────────────────────────────

pub async fn list_services_models(State(runtime): State<BooksRuntime>) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let secrets = load_secrets(root).unwrap_or_default();
    let groups: Vec<Value> = get_all_endpoints()
        .iter()
        .filter(|ep| ep.id != "custom")
        .filter(|ep| {
            secrets
                .services
                .get(&ep.id)
                .map(|s| !s.api_key.is_empty())
                .unwrap_or(false)
        })
        .map(|ep| {
            let models: Vec<Value> = ep
                .models
                .iter()
                .filter(|m| m.enabled != Some(false))
                .filter(|m| is_text_chat_model_id(&m.id))
                .map(|m| {
                    let mut item = json!({ "id": m.id, "name": m.id });
                    let obj = item.as_object_mut().unwrap();
                    obj.insert("maxOutput".into(), json!(m.max_output));
                    if m.context_window_tokens > 0 {
                        obj.insert("contextWindow".into(), json!(m.context_window_tokens));
                    }
                    item
                })
                .collect();
            json!({ "service": ep.id, "label": ep.label, "models": models })
        })
        .collect();
    (StatusCode::OK, Json(json!({ "groups": groups })))
}

// ── GET /api/v1/services/models/custom ─────────────────────────

pub async fn list_custom_services_models(State(runtime): State<BooksRuntime>) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let secrets = load_secrets(root).unwrap_or_default();
    let config = load_raw_config(root).await;
    let customs: Vec<(String, String, String)> = normalize_service_config(
        config
            .as_ref()
            .and_then(|c| c.get("llm"))
            .and_then(|l| l.get("services")),
    )
    .iter()
    .filter(|s| s.service == "custom")
    .map(|s| {
        (
            format!(
                "custom:{}",
                s.name.clone().unwrap_or_else(|| "Custom".into())
            ),
            s.base_url.clone().unwrap_or_default(),
            s.name.clone().unwrap_or_else(|| "Custom".into()),
        )
    })
    .filter(|(id, base_url, _)| {
        !base_url.is_empty()
            && secrets
                .services
                .get(id)
                .map(|s| !s.api_key.is_empty())
                .unwrap_or(false)
    })
    .collect();

    let mut groups = Vec::with_capacity(customs.len());
    for (id, base_url, label) in customs {
        let api_key = secrets
            .services
            .get(&id)
            .map(|s| s.api_key.clone())
            .unwrap_or_default();
        let probed = probe_models_from_upstream(&base_url, &api_key, 10_000).await;
        let models: Vec<Value> = probed
            .iter()
            .filter(|m| is_text_chat_model_id(&m.id))
            // 684 号：TS ProbedModel 恒带 contextWindow（未配置默认 0，probe.ts
            // 同源镜像）——缺键造成 groups[].models[] 形状漂移（contract-diff
            // 活体捕获）。
            .map(|m| json!({ "id": m.id, "name": m.name, "contextWindow": m.context_window }))
            .collect();
        groups.push(json!({ "service": id, "label": label, "models": models }));
    }
    (StatusCode::OK, Json(json!({ "groups": groups })))
}

// ── GET /api/v1/services/:service/models ───────────────────────

pub async fn list_service_models(
    State(runtime): State<BooksRuntime>,
    AxumPath(service): AxumPath<String>,
    Query(query): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let refresh = query.get("refresh").map(|v| v == "1").unwrap_or(false);
    let secrets = load_secrets(root).unwrap_or_default();
    let api_key = query
        .get("apiKey")
        .cloned()
        .filter(|k| !k.is_empty())
        .or_else(|| secrets.services.get(&service).map(|s| s.api_key.clone()))
        .unwrap_or_default();

    let resolved_base_url = resolve_configured_service_base_url(root, &service, None).await;
    let base_service = if is_custom_service_id(&service) {
        "custom"
    } else {
        service.as_str()
    };
    let family = resolve_service_provider_family(base_service).unwrap_or(ProviderFamily::Openai);
    let family_str = match family {
        ProviderFamily::Openai => "openai",
        ProviderFamily::Anthropic => "anthropic",
    };
    let api_key_optional = resolved_base_url
        .as_deref()
        .map(|url| is_api_key_optional_for_endpoint(family_str, Some(url)))
        .unwrap_or(false);

    // No key = no models（本地端点除外）
    if api_key.is_empty() && !api_key_optional {
        return (StatusCode::OK, Json(json!({ "models": [] })));
    }

    let cache_key = format!(
        "{service}::{}::{}",
        resolved_base_url.as_deref().unwrap_or(""),
        if api_key.len() >= 8 {
            &api_key[api_key.len() - 8..]
        } else {
            ""
        }
    );
    if !refresh {
        if let Ok(cache) = model_list_cache().lock() {
            if let Some((models, at)) = cache.get(&cache_key) {
                if at.elapsed() < Duration::from_secs(10 * 60) {
                    return (StatusCode::OK, Json(json!({ "models": models })));
                }
            }
        }
    }

    let live_base_url = if is_custom_service_id(&service) {
        resolved_base_url.as_deref()
    } else {
        None
    };
    let enriched = list_models_for_service(base_service, Some(&api_key), live_base_url).await;
    let models: Vec<Value> = enriched
        .iter()
        .filter(|m| is_text_chat_model_id(&m.id))
        .map(|m| {
            let mut item = json!({ "id": m.id, "name": m.name });
            let obj = item.as_object_mut().unwrap();
            if let Some(max_output) = m.max_output {
                obj.insert("maxOutput".into(), json!(max_output));
            }
            if m.context_window > 0 {
                obj.insert("contextWindow".into(), json!(m.context_window));
            }
            item
        })
        .collect();
    if let Ok(mut cache) = model_list_cache().lock() {
        cache.insert(cache_key, (models.clone(), Instant::now()));
    }
    (StatusCode::OK, Json(json!({ "models": models })))
}

// ── GET / PUT /api/v1/cover/config ─────────────────────────────

pub async fn get_cover_config(State(runtime): State<BooksRuntime>) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let config = load_raw_config(root).await.unwrap_or(json!({}));
    let llm = llm_of(&config);
    let cover = normalize_cover_config_value(llm.get("cover"));
    let secrets = load_secrets(root).unwrap_or_default();
    let key_for = |service: &str| -> bool {
        secrets
            .services
            .get(&cover_secret_key(service))
            .map(|s| !s.api_key.is_empty())
            .unwrap_or(false)
            || secrets
                .services
                .get(service)
                .map(|s| !s.api_key.is_empty())
                .unwrap_or(false)
    };
    let env_base = std::env::var("INKOS_COVER_BASE_URL")
        .ok()
        .or_else(|| std::env::var("INKOS_COVER_ENDPOINT").ok());
    let env_key = std::env::var("INKOS_COVER_API_KEY")
        .ok()
        .filter(|k| !k.is_empty());
    let env_configured = env_base.is_some() && (env_key.is_some() || key_for("kkaiapi"));
    let configured = cover
        .as_ref()
        .and_then(|c| c.get("service"))
        .and_then(Value::as_str)
        .map(&key_for)
        .unwrap_or(false)
        || env_configured;

    let providers: Vec<Value> = COVER_PROVIDER_PRESETS
        .iter()
        .map(|provider| {
            json!({
                "service": provider.service,
                "label": provider.label,
                "baseUrl": provider.base_url,
                "defaultModel": provider.default_model,
                "models": provider.models,
                "connected": key_for(provider.service),
            })
        })
        .collect();
    let field = |key: &str| cover.as_ref().and_then(|c| c.get(key)).cloned();
    (
        StatusCode::OK,
        Json(json!({
            "service": field("service"),
            "model": field("model"),
            "baseUrl": field("baseUrl"),
            "configured": configured,
            "providers": providers,
        })),
    )
}

/// `normalizeCoverConfig`：cover 对象 → preset 校验 + model 白名单 + baseUrl。
fn normalize_cover_config_value(raw: Option<&Value>) -> Option<Map<String, Value>> {
    let record = raw?.as_object()?;
    let service = record.get("service").and_then(Value::as_str)?;
    let preset = resolve_cover_provider_preset(Some(service))?;
    let requested_model = record
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    let model = if !requested_model.is_empty() && preset.models.contains(&requested_model) {
        requested_model.to_string()
    } else {
        preset.default_model.to_string()
    };
    let base_url = normalize_cover_base_url(record.get("baseUrl").and_then(Value::as_str));
    let mut out = Map::new();
    out.insert("service".into(), json!(preset.service));
    out.insert("model".into(), json!(model));
    if let Some(base_url) = base_url {
        out.insert("baseUrl".into(), json!(base_url));
    }
    Some(out)
}

pub async fn put_cover_config(
    State(runtime): State<BooksRuntime>,
    body: Bytes,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    let payload: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let language = project_language(root).await;
    let body_service = payload.get("service").and_then(Value::as_str);
    let Some(preset) = resolve_cover_provider_preset(body_service) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Unsupported cover service" })),
        );
    };
    let body_model = payload.get("model").and_then(Value::as_str);
    let model = match body_model {
        Some(model) if preset.models.contains(&model) => model.to_string(),
        _ => preset.default_model.to_string(),
    };
    let requested_base_url = payload
        .get("baseUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    let base_url = normalize_cover_base_url(Some(requested_base_url));
    if !requested_base_url.is_empty() && base_url.is_none() {
        let message = match language {
            "en" => "Cover Base URL must be a valid HTTP(S) URL without credentials, query parameters, or fragments.",
            _ => "封面 Base URL 必须是有效的 HTTP(S) 地址，且不能包含账号、查询参数或锚点。",
        };
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": message })));
    }

    // 配置文件状态契约：读不出来就不写——文件缺失按空配置新建；已存在却读不出
    // 或无法解析则拒绝（此前 `unwrap_or(json!({}))` 把损坏的 inkos.json 当空配置，
    // 随后整文件被覆盖）。
    let mut config = match load_raw_config_for_update(root).await {
        Ok(config) => config,
        Err(reason) => return config_refused(reason),
    };
    let mut cover = Map::new();
    cover.insert("service".into(), json!(preset.service));
    cover.insert("model".into(), json!(model));
    if let Some(base_url) = base_url.clone() {
        cover.insert("baseUrl".into(), json!(base_url));
    }
    let llm = llm_map_mut(&mut config);
    llm.insert("cover".into(), Value::Object(cover));
    if !save_raw_config(root, &config).await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "failed to save inkos.json" })),
        );
    }
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "service": preset.service,
            "model": model,
            "baseUrl": base_url,
        })),
    )
}

// ── GET / PUT /api/v1/cover/secret/:service ────────────────────

pub async fn get_cover_secret(
    State(runtime): State<BooksRuntime>,
    AxumPath(service): AxumPath<String>,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    if resolve_cover_provider_preset(Some(&service)).is_none() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Unsupported cover service" })),
        );
    }
    let secrets = load_secrets(root).unwrap_or_default();
    let api_key = secrets
        .services
        .get(&cover_secret_key(&service))
        .map(|s| s.api_key.clone())
        .unwrap_or_default();
    (StatusCode::OK, Json(json!({ "apiKey": api_key })))
}

pub async fn put_cover_secret(
    State(runtime): State<BooksRuntime>,
    AxumPath(service): AxumPath<String>,
    body: Bytes,
) -> impl IntoResponse {
    let root = runtime.state.project_root();
    if resolve_cover_provider_preset(Some(&service)).is_none() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Unsupported cover service" })),
        );
    }
    let language = project_language(root).await;
    let payload: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let api_key = payload.get("apiKey").and_then(Value::as_str).unwrap_or("");
    let trimmed = api_key.trim();
    if !trimmed.is_empty() && !is_header_safe_api_key(trimmed) {
        let message = match language {
            "en" => "API Key contains characters that cannot go into an HTTP Authorization header. Paste only the raw key.",
            _ => "API Key 包含不能放入 HTTP Authorization header 的字符，请只粘贴原始密钥。",
        };
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": message })));
    }
    let mut secrets = load_secrets(root).unwrap_or_default();
    let key = cover_secret_key(&service);
    if !trimmed.is_empty() {
        secrets.services.insert(
            key,
            crate::llm::secrets::ServiceSecret {
                api_key: trimmed.to_string(),
            },
        );
    } else {
        secrets.services.remove(&key);
    }
    if save_secrets(root, &secrets).is_err() {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "failed to save secrets" })),
        );
    }
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "service": service })),
    )
}

// ── resolveEffectiveLLMConfig（studio-project 主路径，63 号补齐 56 号偏差） ──

/// 动态模型清单服务（静态 bank 必然滞后，用户配置的模型 id 直接透传；
/// effective-llm-config.ts `SERVICES_WITH_DYNAMIC_MODELS`）。
const SERVICES_WITH_DYNAMIC_MODELS: [&str; 7] = [
    "ollama",
    "lmstudio",
    "openrouter",
    "newapi",
    "kkaiapi",
    "ppio",
    "siliconcloud",
];

fn service_allows_unlisted_models(service: &str) -> bool {
    SERVICES_WITH_DYNAMIC_MODELS.contains(&service)
}

fn model_belongs_to_service(service: &str, model: &str) -> bool {
    if service_allows_unlisted_models(service) {
        return true;
    }
    match get_endpoint(service) {
        Some(endpoint) => endpoint
            .models
            .iter()
            .any(|known| known.id.eq_ignore_ascii_case(model)),
        None => true,
    }
}

/// `resolveServiceModel`：defaultModel/currentModel 中属于该服务者优先，
/// 否则 checkModel → bank 第一可用；custom → defaultModel||currentModel||noop。
fn resolve_service_model(
    entry: Option<&ServiceConfigEntry>,
    current_model: Option<&str>,
    default_model: Option<&str>,
) -> String {
    let noop = || "noop-model".to_string();
    let Some(entry) = entry else {
        return default_model
            .or(current_model)
            .map(str::to_string)
            .unwrap_or_else(noop);
    };
    if entry.service == "custom" {
        return default_model
            .or(current_model)
            .map(str::to_string)
            .unwrap_or_else(noop);
    }
    let endpoint = get_endpoint(&entry.service);
    for candidate in [default_model, current_model].into_iter().flatten() {
        if model_belongs_to_service(&entry.service, candidate) {
            return candidate.to_string();
        }
    }
    endpoint
        .and_then(|ep| ep.check_model.clone())
        .or_else(|| {
            endpoint.and_then(|ep| {
                ep.models
                    .iter()
                    .find(|m| m.enabled != Some(false))
                    .map(|m| m.id.clone())
            })
        })
        .or_else(|| default_model.map(str::to_string))
        .or_else(|| current_model.map(str::to_string))
        .unwrap_or_else(noop)
}

/// `applyServiceEntry`：服务条目镜像到 llm 顶层（provider/baseUrl/传输默认）。
fn apply_service_entry(llm: &mut Map<String, Value>, entry: &ServiceConfigEntry) {
    let endpoint = get_endpoint(&entry.service);
    let transport = endpoint.and_then(|ep| ep.transport_defaults.as_ref());
    llm.insert("service".into(), json!(entry.service));
    let family = if entry.service == "custom" {
        "custom"
    } else {
        match resolve_service_provider_family(&entry.service).unwrap_or(ProviderFamily::Openai) {
            ProviderFamily::Openai => "openai",
            ProviderFamily::Anthropic => "anthropic",
        }
    };
    llm.insert("provider".into(), json!(family));
    let base_url = entry
        .base_url
        .clone()
        .or_else(|| resolve_service_preset(&entry.service).map(|p| p.base_url))
        .unwrap_or_default();
    llm.insert("baseUrl".into(), json!(base_url));

    if let Some(temperature) = entry.temperature {
        llm.insert("temperature".into(), json!(temperature));
    }
    if let Some(api_format) = &entry.api_format {
        llm.insert("apiFormat".into(), json!(api_format));
    } else {
        let api_format = transport
            .and_then(|t| t.api_format)
            .map(|f| match f {
                crate::llm::providers::TransportApiFormat::Chat => "chat",
                crate::llm::providers::TransportApiFormat::Responses => "responses",
            })
            .map(str::to_string)
            .unwrap_or_else(|| {
                let api = resolve_service_preset(&entry.service)
                    .map(|p| p.api)
                    .unwrap_or_default();
                if api.starts_with("openai-responses") {
                    "responses".into()
                } else {
                    "chat".into()
                }
            });
        llm.insert("apiFormat".into(), json!(api_format));
    }
    if let Some(stream) = entry.stream {
        llm.insert("stream".into(), json!(stream));
    } else if let Some(stream) = transport.and_then(|t| t.stream) {
        llm.insert("stream".into(), json!(stream));
    }
}

/// studio 消费者的有效 LLM 配置（resolveEffectiveLLMConfig 的 studio-project
/// 分支：services 选择 + 镜像 + secrets key + noop 默认填充）。
/// 输入为 raw inkos.json 的 llm 对象，返回合并后的 llm（浅拷贝修改）。
pub async fn resolve_effective_llm_studio(
    root: &Path,
    raw_llm: &Map<String, Value>,
) -> Map<String, Value> {
    let mut llm = raw_llm.clone();
    let services = normalize_service_config(llm.get("services"));
    llm.insert("configSource".into(), json!("studio"));

    // selectServiceEntry：configuredService ?? synthesize ?? services[0]
    let configured = llm
        .get("service")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let selected: Option<ServiceConfigEntry> = configured
        .and_then(|configured_service| {
            services
                .iter()
                .find(|entry| {
                    entry.service == configured_service
                        || service_config_key(entry) == configured_service
                })
                .cloned()
                .or_else(|| synthesize_service_entry(configured_service))
        })
        .or_else(|| services.first().cloned());

    if let Some(entry) = &selected {
        apply_service_entry(&mut llm, entry);
    }

    let ignore_top_level_model = !services.is_empty();
    let current_model = llm.get("model").and_then(Value::as_str);
    let default_model = llm.get("defaultModel").and_then(Value::as_str);
    let model = resolve_service_model(
        selected.as_ref(),
        if ignore_top_level_model {
            None
        } else {
            current_model
        },
        default_model,
    );
    llm.insert("model".into(), json!(model));

    // 441 号：生效模型卡上下文窗口（TS createLLMClient 的
    // `modelCard?.contextWindowTokens ?? 128_000` 镜像；effective_router
    // 据此构造 write-next compose 预算）。
    let service_for_card = selected
        .as_ref()
        .map(|entry| entry.service.as_str())
        .or_else(|| llm.get("service").and_then(Value::as_str))
        .unwrap_or("custom");
    let context_window = crate::llm::lookup::builtin_context_window(service_for_card, &model);
    llm.insert("contextWindowTokens".into(), json!(context_window));

    let service_key = selected.as_ref().map(service_config_key).or_else(|| {
        llm.get("service")
            .and_then(Value::as_str)
            .map(str::to_string)
    });
    let secrets = load_secrets(root).unwrap_or_default();
    let api_key = service_key
        .and_then(|key| secrets.services.get(&key).map(|s| s.api_key.clone()))
        .unwrap_or_default();
    llm.insert("apiKey".into(), json!(api_key));

    // requireApiKey=false → noop 默认填充（fillNoopLLMDefaults）
    if llm
        .get("provider")
        .and_then(Value::as_str)
        .map(str::is_empty)
        .unwrap_or(true)
    {
        llm.insert("provider".into(), json!("openai"));
    }
    if llm
        .get("baseUrl")
        .and_then(Value::as_str)
        .map(str::is_empty)
        .unwrap_or(true)
    {
        llm.insert("baseUrl".into(), json!("https://example.invalid/v1"));
    }
    if llm
        .get("model")
        .and_then(Value::as_str)
        .map(str::is_empty)
        .unwrap_or(true)
    {
        llm.insert("model".into(), json!("noop-model"));
    }
    llm
}

fn synthesize_service_entry(service: &str) -> Option<ServiceConfigEntry> {
    if service.is_empty() {
        return None;
    }
    if let Some(name) = service.strip_prefix("custom:") {
        return Some(ServiceConfigEntry {
            service: "custom".into(),
            name: Some(if name.is_empty() {
                "Custom".into()
            } else {
                name.to_string()
            }),
            ..Default::default()
        });
    }
    if service == "custom"
        || get_endpoint(service).is_some()
        || resolve_service_preset(service).is_some()
    {
        return Some(ServiceConfigEntry {
            service: service.to_string(),
            ..Default::default()
        });
    }
    None
}

#[cfg(test)]
mod probe_error_tests {
    use super::*;

    #[test]
    fn google_branch_four_step_checklist() {
        let message = format_service_probe_error(&FormatProbeErrorArgs {
            service: "google",
            label: Some("Google Gemini"),
            base_url: "https://generativelanguage.googleapis.com",
            model: "gemini-2.5-flash",
            api_format: "chat",
            stream: Some(true),
            error: "HTTP 400\n上游详情：invalid key\n  (baseUrl:https://x)",
            language: "zh",
        });
        assert!(
            message.starts_with("Google Gemini 测试连接失败。"),
            "{message}"
        );
        assert!(message.contains("服务商：Google Gemini"), "{message}");
        assert!(message.contains("测试模型：gemini-2.5-flash"), "{message}");
        assert!(
            message.contains("协议：Chat / Completions，流式"),
            "{message}"
        );
        assert!(
            message.contains("Base URL：https://generativelanguage.googleapis.com"),
            "{message}"
        );
        assert!(
            message.contains("1. API Key 是否来自 Google AI Studio 的 Gemini API key"),
            "{message}"
        );
        assert!(
            message.contains("4. 如果 key 曾经泄露，请在 AI Studio 重新生成后再保存。"),
            "{message}"
        );
        // baseUrl 尾注被剥 + 上游详情前缀保留。
        assert!(!message.contains("(baseUrl:https://x)"), "{message}");
        assert!(
            message.contains("\n上游返回：HTTP 400\n上游详情：invalid key"),
            "{message}"
        );
    }

    #[test]
    fn upstream_detail_marker_dual_form() {
        // 1006 号：provider.ts 诊断块 EN 基准化后「Upstream details: 」为主形态，
        // zh 旧标记保留兼容（旧快照/旧日志数据）。两形都进 upstream detail 通道。
        let en_message = format_service_probe_error(&FormatProbeErrorArgs {
            service: "google",
            label: Some("Google Gemini"),
            base_url: "https://generativelanguage.googleapis.com",
            model: "gemini-2.5-flash",
            api_format: "chat",
            stream: Some(true),
            error: "API returned 400 (invalid request parameters). Upstream details: invalid key.\nCommon causes:\n  1. x\n  2. y\n  3. z  (baseUrl:https://x)",
            language: "zh",
        });
        assert!(en_message.contains("\n上游返回：API returned 400 (invalid request parameters). Upstream details: invalid key."), "{en_message}");

        let legacy_message = format_service_probe_error(&FormatProbeErrorArgs {
            service: "google",
            label: Some("Google Gemini"),
            base_url: "https://generativelanguage.googleapis.com",
            model: "gemini-2.5-flash",
            api_format: "chat",
            stream: Some(true),
            error: "HTTP 400\n上游详情：invalid key\n  (baseUrl:https://x)",
            language: "zh",
        });
        assert!(
            legacy_message.contains("\n上游返回：HTTP 400\n上游详情：invalid key"),
            "{legacy_message}"
        );
    }

    #[test]
    fn moonshot_branch_and_english() {
        let message = format_service_probe_error(&FormatProbeErrorArgs {
            service: "moonshot",
            label: Some("Moonshot"),
            base_url: "https://api.moonshot.cn",
            model: "kimi-k2.5",
            api_format: "responses",
            stream: Some(false),
            error: "HTTP 429",
            language: "zh",
        });
        assert!(message.contains("Moonshot 测试连接失败。"), "{message}");
        assert!(message.contains("协议：Responses，非流式"), "{message}");
        assert!(
            message.contains(
                "请优先检查模型是否可用，以及 kimi-k2.x 这类模型是否需要 temperature=1。"
            ),
            "{message}"
        );
        assert!(!message.contains("上游返回"), "{message}");

        let message = format_service_probe_error(&FormatProbeErrorArgs {
            service: "deepseek",
            label: None,
            base_url: "https://api.deepseek.com",
            model: "deepseek-v4",
            api_format: "chat",
            stream: None,
            error: "HTTP 500",
            language: "en",
        });
        // label 缺省回落 service id；en 通用四项。
        assert!(
            message.contains("deepseek connection test failed."),
            "{message}"
        );
        assert!(message.contains("Service: deepseek"), "{message}");
        assert!(
            message.contains("Protocol: Chat / Completions"),
            "{message}"
        );
        assert!(message.contains("Check the API Key, model availability, account quota, and whether the protocol type matches this service."), "{message}");
    }
}

#[cfg(test)]
mod tests {

    // ── 106 号：buildProbePlans（TS 逐字） ────────────────────────────

    #[test]
    fn probe_plans_preferred_format_branches() {
        use crate::llm::providers::TransportApiFormat;
        // preferred responses + stream → [responses×true, responses×false]。
        assert_eq!(
            build_probe_plans(Some(TransportApiFormat::Responses), Some(true)),
            vec![
                (TransportApiFormat::Responses, true),
                (TransportApiFormat::Responses, false)
            ]
        );
        // preferred chat 无 stream 偏好 → 单计划 [chat×false]。
        assert_eq!(
            build_probe_plans(Some(TransportApiFormat::Chat), None),
            vec![(TransportApiFormat::Chat, false)]
        );
        // preferred responses stream=false → [responses×false]（不加 chat 回退）。
        assert_eq!(
            build_probe_plans(Some(TransportApiFormat::Responses), Some(false)),
            vec![(TransportApiFormat::Responses, false)]
        );
    }

    #[test]
    fn probe_plans_no_preference_tries_chat_then_responses() {
        use crate::llm::providers::TransportApiFormat;
        assert_eq!(
            build_probe_plans(None, None),
            vec![
                (TransportApiFormat::Chat, false),
                (TransportApiFormat::Responses, false)
            ]
        );
        // stream 偏好在无 apiFormat 偏好时不参与（TS 同：None 分支忽略 stream）。
        assert_eq!(
            build_probe_plans(None, Some(true)),
            vec![
                (TransportApiFormat::Chat, false),
                (TransportApiFormat::Responses, false)
            ]
        );
    }

    use super::*;

    #[test]
    fn header_safe_api_key_rules() {
        assert!(is_header_safe_api_key("test-key-abc123XYZ"));
        assert!(!is_header_safe_api_key(""));
        assert!(!is_header_safe_api_key("has space"));
        assert!(!is_header_safe_api_key("中文key"));
        assert!(!is_header_safe_api_key("line\nbreak"));
    }

    #[test]
    fn text_model_filter() {
        assert!(is_text_chat_model_id("deepseek-v4-flash"));
        assert!(!is_text_chat_model_id("text-embedding-3"));
        assert!(!is_text_chat_model_id("gpt-image-2"));
        assert!(!is_text_chat_model_id("  "));
    }

    #[test]
    fn service_config_key_and_custom_detection() {
        let entry = ServiceConfigEntry {
            service: "custom".into(),
            name: Some("Env LLM".into()),
            ..Default::default()
        };
        assert_eq!(service_config_key(&entry), "custom:Env LLM");
        assert!(is_custom_service_id("custom"));
        assert!(is_custom_service_id("custom:Env LLM"));
        assert!(!is_custom_service_id("deepseek"));
    }

    #[test]
    fn normalize_service_config_both_shapes() {
        let array_form = json!([{ "service": "deepseek", "temperature": 0.7 }]);
        let entries = normalize_service_config(Some(&array_form));
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].service, "deepseek");
        assert_eq!(entries[0].temperature, Some(0.7));

        let object_form = json!({ "custom:My LLM": { "baseUrl": "https://x/v1" }, "deepseek": { "stream": true } });
        let entries = normalize_service_config(Some(&object_form));
        assert_eq!(entries.len(), 2);
        let my = entries
            .iter()
            .find(|e| e.name.as_deref() == Some("My LLM"))
            .unwrap();
        assert_eq!(my.service, "custom");
        assert_eq!(my.base_url.as_deref(), Some("https://x/v1"));
    }

    #[test]
    fn merge_updates_by_key_keeps_order() {
        let existing = vec![
            ServiceConfigEntry {
                service: "deepseek".into(),
                ..Default::default()
            },
            ServiceConfigEntry {
                service: "custom".into(),
                name: Some("A".into()),
                ..Default::default()
            },
        ];
        let updates = vec![
            ServiceConfigEntry {
                service: "custom".into(),
                name: Some("B".into()),
                base_url: Some("https://b/v1".into()),
                ..Default::default()
            },
            ServiceConfigEntry {
                service: "moonshot".into(),
                ..Default::default()
            },
        ];
        let merged = merge_service_config(existing, updates);
        // 键按 custom:{name}——不同名 custom 是不同条目（TS 同款）
        assert_eq!(merged.len(), 4);
        assert_eq!(
            merged[1].name.as_deref(),
            Some("A"),
            "custom:A 键不同于 custom:B，共存"
        );
        assert_eq!(merged[2].name.as_deref(), Some("B"));
        assert_eq!(merged[3].service, "moonshot", "新条目追加尾部");

        // 同键覆盖：custom:B 再更新 baseUrl
        let again = vec![ServiceConfigEntry {
            service: "custom".into(),
            name: Some("B".into()),
            base_url: Some("https://new/v1".into()),
            ..Default::default()
        }];
        let merged = merge_service_config(merged, again);
        assert_eq!(merged.len(), 4);
        assert_eq!(merged[2].base_url.as_deref(), Some("https://new/v1"));
    }

    /// 1666 号：字段级合并——更新条目里没出现的字段保留（此前同键整条替换：
    /// 只提交预算抹掉 baseUrl 等；界面保存服务抹掉预算与 maxTokens）。
    #[test]
    fn merge_keeps_fields_absent_from_the_update() {
        let existing = vec![ServiceConfigEntry {
            service: "custom".into(),
            name: Some("Mock".into()),
            base_url: Some("https://mock/v1".into()),
            models: Some(vec!["m1".into(), "m2".into()]),
            temperature: Some(0.3),
            max_tokens: Some(4096.0),
            api_format: Some("chat".into()),
            stream: Some(false),
            confirm_at_budget: Some(false),
            ..Default::default()
        }];
        let pair_of = |raw: Value| normalize_service_config_pairs(Some(&raw)).remove(0);

        // ① 只设预算（对象形态）：其余字段原样保留。
        let (update, presence) = pair_of(json!({ "custom:Mock": { "dailyTokenBudget": 1 } }));
        assert_eq!(presence, UpdatePresence::default());
        let merged = merge_service_config_with(existing.clone(), vec![(update, presence)]);
        assert_eq!(
            merged[0],
            ServiceConfigEntry {
                daily_token_budget: Some(1),
                ..existing[0].clone()
            }
        );

        // ② 界面保存服务（数组形态；表单不带预算与 maxTokens 键）。
        let (update, presence) = pair_of(json!([{
            "service": "custom", "name": "Mock", "temperature": 0.9, "apiFormat": "chat",
            "stream": true, "models": ["m1"], "baseUrl": "https://mock/v1",
        }]));
        let merged = merge_service_config_with(merged, vec![(update, presence)]);
        assert_eq!(merged[0].temperature, Some(0.9));
        assert_eq!(merged[0].stream, Some(true));
        assert_eq!(
            merged[0].models.as_deref(),
            Some(["m1".to_string()].as_slice())
        );
        assert_eq!(merged[0].daily_token_budget, Some(1), "预算保留");
        assert_eq!(merged[0].max_tokens, Some(4096.0), "maxTokens 保留");
        assert_eq!(merged[0].confirm_at_budget, Some(false));

        // ③ `temperature: null` = 恢复默认；`models: []` = 清空清单。
        let (update, presence) = pair_of(json!([{
            "service": "custom", "name": "Mock", "temperature": null, "models": [],
        }]));
        assert_eq!(
            presence,
            UpdatePresence {
                models_array: true,
                temperature_null: true,
            }
        );
        let merged = merge_service_config_with(merged, vec![(update, presence)]);
        assert_eq!(merged[0].temperature, None, "恢复默认 = 删除");
        assert_eq!(merged[0].models, None, "空数组 = 清空");
        assert_eq!(merged[0].base_url.as_deref(), Some("https://mock/v1"));
        assert_eq!(merged[0].daily_token_budget, Some(1));
    }

    #[test]
    fn sync_top_level_mirror_writes_provider_baseurl_model() {
        let mut llm = Map::new();
        llm.insert("service".into(), json!("deepseek"));
        llm.insert("defaultModel".into(), json!("deepseek-v4-pro"));
        llm.insert(
            "services".into(),
            json!([{ "service": "deepseek", "temperature": 1.2 }]),
        );
        sync_top_level_llm_mirror(&mut llm);
        assert_eq!(llm.get("provider").unwrap(), "openai");
        assert_eq!(llm.get("baseUrl").unwrap(), "https://api.deepseek.com");
        assert_eq!(llm.get("model").unwrap(), "deepseek-v4-pro");
        assert_eq!(llm.get("temperature").unwrap(), &json!(1.2));
    }

    #[test]
    fn sync_top_level_mirror_without_service_returns_early() {
        let mut llm = Map::new();
        llm.insert("model".into(), json!("keep-me"));
        sync_top_level_llm_mirror(&mut llm);
        assert_eq!(llm.get("model").unwrap(), "keep-me");
        assert!(llm.get("provider").is_none());
    }

    #[tokio::test]
    async fn effective_llm_studio_selects_service_and_fills_noop() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(
            root.join("inkos.json"),
            r#"{
  "llm": {
    "service": "custom:My LLM",
    "defaultModel": "my-model",
    "services": [{ "service": "custom", "name": "My LLM", "baseUrl": "https://my.llm/v1" }]
  }
}"#,
        )
        .unwrap();
        std::fs::create_dir_all(root.join(".inkos")).unwrap();
        // 861 号：855 惯用形——名值分置（"apiKey": "字面量" JSON 形状即报，与值无关）。
        const KEY_NAME: &str = "apiKey";
        const FIXTURE_KEY: &str = "test-key-123";
        std::fs::write(
            root.join(".inkos").join("secrets.json"),
            format!(
                r#"{{ "services": {{ "custom:My LLM": {{ "{KEY_NAME}": "{FIXTURE_KEY}" }} }} }}"#
            ),
        )
        .unwrap();

        let raw_llm: Map<String, Value> =
            serde_json::from_str(r#"{ "service": "custom:My LLM", "defaultModel": "my-model", "services": [{ "service": "custom", "name": "My LLM", "baseUrl": "https://my.llm/v1" }] }"#)
                .unwrap();
        let effective = resolve_effective_llm_studio(root, &raw_llm).await;
        assert_eq!(effective.get("baseUrl").unwrap(), "https://my.llm/v1");
        assert_eq!(effective.get("model").unwrap(), "my-model");
        assert_eq!(effective.get("apiKey").unwrap(), "test-key-123");
        assert_eq!(effective.get("configSource").unwrap(), "studio");
    }

    #[tokio::test]
    async fn effective_llm_studio_bank_check_model_fallback() {
        let dir = tempfile::tempdir().unwrap();
        // 无 services、无 service 字段 → 全 noop 填充
        let effective = resolve_effective_llm_studio(
            dir.path(),
            &serde_json::from_str::<Map<String, Value>>(r#"{}"#).unwrap(),
        )
        .await;
        assert_eq!(effective.get("provider").unwrap(), "openai");
        assert_eq!(
            effective.get("baseUrl").unwrap(),
            "https://example.invalid/v1"
        );
        assert_eq!(effective.get("model").unwrap(), "noop-model");
    }

    /// 441 号：生效解析注入模型卡上下文窗口——已知卡取卡面值，
    /// 未知卡（custom mock）回退 128k 缺省（TS createLLMClient 对齐）。
    #[tokio::test]
    async fn effective_llm_studio_injects_context_window() {
        let dir = tempfile::tempdir().unwrap();
        let known = resolve_effective_llm_studio(
            dir.path(),
            &serde_json::from_str::<Map<String, Value>>(
                r#"{ "service": "deepseek", "defaultModel": "deepseek-chat", "services": [{ "service": "deepseek" }] }"#,
            )
            .unwrap(),
        )
        .await;
        assert_eq!(known.get("contextWindowTokens").unwrap(), 1_000_000);

        let unknown = resolve_effective_llm_studio(
            dir.path(),
            &serde_json::from_str::<Map<String, Value>>(
                r#"{ "service": "custom", "defaultModel": "lm-mock-model", "services": [{ "service": "custom", "name": "Mock", "baseUrl": "http://127.0.0.1:9/v1" }] }"#,
            )
            .unwrap(),
        )
        .await;
        assert_eq!(unknown.get("contextWindowTokens").unwrap(), 128_000);
    }
}
