//! Interface locales, unified `ErrorCode` enum, and three-language error catalog.
//!
//! Supported locales: `en`, `zh-CN`, `zh-TW`.
//! Public API errors carry `{ code, message, params? }` so clients can translate
//! persisted error codes in their current locale while still having a safe
//! localized fallback string from the server.

use std::collections::BTreeMap;
use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Serialize};

/// Resolved interface language supported across server, desktop, mobile, and web.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
pub enum Locale {
    #[default]
    #[serde(rename = "en")]
    En,
    #[serde(rename = "zh-CN")]
    ZhCn,
    #[serde(rename = "zh-TW")]
    ZhTw,
}

impl Locale {
    /// Returns the BCP-47 language tag string (`en`, `zh-CN`, or `zh-TW`).
    pub const fn tag(self) -> &'static str {
        match self {
            Self::En => "en",
            Self::ZhCn => "zh-CN",
            Self::ZhTw => "zh-TW",
        }
    }

    /// Resolves a raw language tag or `Accept-Language` header to a supported [`Locale`].
    ///
    /// Recognizes Hans/Hant script subtags and regional aliases (`zh-SG` -> `zh-CN`,
    /// `zh-HK`/`zh-MO`/`zh-TW` -> `zh-TW`), falling back to [`Locale::En`].
    pub fn negotiate(accept_language: &str) -> Self {
        for part in accept_language.split(',') {
            let tag = part.split(';').next().unwrap_or("").trim();
            if let Some(locale) = Self::from_tag(tag) {
                return locale;
            }
        }
        Self::En
    }

    /// Parses a single BCP-47 tag into a supported [`Locale`], returning `None` if unsupported.
    pub fn from_tag(tag: &str) -> Option<Self> {
        let lower = tag.trim().to_ascii_lowercase().replace('_', "-");
        if lower.is_empty() || lower == "*" {
            return None;
        }
        if lower == "en" || lower.starts_with("en-") {
            return Some(Self::En);
        }
        if lower == "zh" || lower.starts_with("zh-") {
            if lower.contains("hant")
                || lower.contains("-tw")
                || lower.contains("-hk")
                || lower.contains("-mo")
            {
                return Some(Self::ZhTw);
            }
            return Some(Self::ZhCn);
        }
        None
    }
}

impl fmt::Display for Locale {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.tag())
    }
}

/// Account-level interface language preference (`system` or an explicit [`Locale`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[cfg_attr(
    feature = "sqlx",
    derive(sqlx::Type),
    sqlx(type_name = "text", rename_all = "snake_case")
)]
pub enum LanguagePreference {
    #[default]
    #[serde(rename = "system")]
    System,
    #[serde(rename = "en")]
    En,
    #[serde(rename = "zh-CN")]
    #[cfg_attr(feature = "sqlx", sqlx(rename = "zh-CN"))]
    ZhCn,
    #[serde(rename = "zh-TW")]
    #[cfg_attr(feature = "sqlx", sqlx(rename = "zh-TW"))]
    ZhTw,
}

impl LanguagePreference {
    /// Resolves this preference against the device/browser locale list.
    pub fn resolve(self, system_accept_language: &str) -> Locale {
        match self {
            Self::System => Locale::negotiate(system_accept_language),
            Self::En => Locale::En,
            Self::ZhCn => Locale::ZhCn,
            Self::ZhTw => Locale::ZhTw,
        }
    }

    /// Returns the canonical storage/wire string.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::System => "system",
            Self::En => "en",
            Self::ZhCn => "zh-CN",
            Self::ZhTw => "zh-TW",
        }
    }
}

impl fmt::Display for LanguagePreference {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for LanguagePreference {
    type Err = ();

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "system" => Ok(Self::System),
            "en" => Ok(Self::En),
            "zh-CN" => Ok(Self::ZhCn),
            "zh-TW" => Ok(Self::ZhTw),
            _ => Err(()),
        }
    }
}

/// Parameter value allowed in localized error message interpolation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ErrorParam {
    String(String),
    Int(i64),
    Uint(u64),
}

impl From<String> for ErrorParam {
    fn from(v: String) -> Self {
        Self::String(v)
    }
}

impl From<&str> for ErrorParam {
    fn from(v: &str) -> Self {
        Self::String(v.to_owned())
    }
}

impl From<i64> for ErrorParam {
    fn from(v: i64) -> Self {
        Self::Int(v)
    }
}

impl From<u64> for ErrorParam {
    fn from(v: u64) -> Self {
        Self::Uint(v)
    }
}

impl From<u16> for ErrorParam {
    fn from(v: u16) -> Self {
        Self::Uint(u64::from(v))
    }
}

impl From<usize> for ErrorParam {
    fn from(v: usize) -> Self {
        Self::Uint(v as u64)
    }
}

impl fmt::Display for ErrorParam {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::String(s) => f.write_str(s),
            Self::Int(n) => write!(f, "{n}"),
            Self::Uint(n) => write!(f, "{n}"),
        }
    }
}

/// Named parameter map for error message interpolation.
pub type ErrorParams = BTreeMap<String, ErrorParam>;

/// Unified public API error envelope returned by `/api/v1` and `/api/v1/ws`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApiErrorBody {
    pub code: ErrorCode,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<ErrorParams>,
}

impl ApiErrorBody {
    /// Builds a localized error body from an [`ErrorCode`] and [`Locale`].
    pub fn localized(code: ErrorCode, locale: Locale, params: Option<ErrorParams>) -> Self {
        let message = code.format(locale, params.as_ref());
        Self {
            code,
            message,
            params: params.filter(|p| !p.is_empty()),
        }
    }
}

/// Interpolates `{name}` placeholders in a template string using `params`.
/// Unknown placeholders are left untouched so callers never panic or silently lose context.
pub fn interpolate(template: &str, params: Option<&ErrorParams>) -> String {
    let Some(params) = params.filter(|p| !p.is_empty()) else {
        return template.to_owned();
    };
    let mut out = String::with_capacity(template.len() + 16);
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after_open = &rest[open + 1..];
        if let Some(close) = after_open.find('}') {
            let key = &after_open[..close];
            if let Some(val) = params.get(key) {
                let _ = fmt::write(&mut out, format_args!("{val}"));
            } else {
                out.push('{');
                out.push_str(key);
                out.push('}');
            }
            rest = &after_open[close + 1..];
        } else {
            out.push('{');
            rest = after_open;
        }
    }
    out.push_str(rest);
    out
}

/// Generates the `ErrorCode` enum, its `as_str` / `FromStr` / `http_status` /
/// `template(Locale)` methods, and the static three-language catalog.
macro_rules! define_error_codes {
    ($(
        $variant:ident => ($code:literal, $status:literal, $en:literal, $zh_cn:literal, $zh_tw:literal)
    ),* $(,)?) => {
        /// Machine-readable public error identity shared across server and clients.
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
        #[serde(rename_all = "snake_case")]
        #[non_exhaustive]
        pub enum ErrorCode {
            $(
                #[serde(rename = $code)]
                $variant,
            )*
        }

        impl ErrorCode {
            /// Returns the canonical snake_case error code string.
            pub const fn as_str(self) -> &'static str {
                match self {
                    $(Self::$variant => $code,)*
                }
            }

            /// Returns the default HTTP status code for this error.
            pub const fn http_status(self) -> u16 {
                match self {
                    $(Self::$variant => $status,)*
                }
            }

            /// Returns the raw localized message template (possibly containing `{param}` placeholders).
            pub const fn template(self, locale: Locale) -> &'static str {
                match (self, locale) {
                    $((Self::$variant, Locale::En) => $en,)*
                    $((Self::$variant, Locale::ZhCn) => $zh_cn,)*
                    $((Self::$variant, Locale::ZhTw) => $zh_tw,)*
                }
            }

            /// Renders the localized message with optional named parameter interpolation.
            pub fn format(self, locale: Locale, params: Option<&ErrorParams>) -> String {
                interpolate(self.template(locale), params)
            }

            /// Lists every defined error code (useful for catalog checks and client bindings).
            pub const fn all() -> &'static [Self] {
                &[$(Self::$variant),*]
            }
        }

        impl fmt::Display for ErrorCode {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(self.as_str())
            }
        }

        impl FromStr for ErrorCode {
            type Err = ();

            fn from_str(s: &str) -> Result<Self, Self::Err> {
                match s {
                    $($code => Ok(Self::$variant),)*
                    _ => Err(()),
                }
            }
        }
    };
}

// Catalog ported from the canonical Ochi i18n message set (`en`, `zh-CN`, `zh-TW`),
// cleaned for the unified Rust architecture (threads, routines, assistants, memories).
define_error_codes! {
    // ── Core HTTP & Auth ──────────────────────────────────────────────────────
    InternalError => (
        "internal_error", 500,
        "The service could not complete the request. Please try again.",
        "服务暂时无法完成请求，请重试。",
        "服務暫時無法完成請求，請重試。"
    ),
    BadRequest => (
        "bad_request", 400,
        "Please check the request and try again.",
        "请检查请求后重试。",
        "請檢查請求後重試。"
    ),
    InvalidJson => (
        "invalid_json", 400,
        "The request body is not valid JSON.",
        "请求体不是有效的 JSON。",
        "請求內容不是有效的 JSON。"
    ),
    InvalidResourceId => (
        "invalid_resource_id", 400,
        "The requested identifier is not valid.",
        "请求的标识符无效。",
        "請求的識別碼無效。"
    ),
    InvalidPagination => (
        "invalid_pagination", 400,
        "The pagination parameters are invalid.",
        "分页参数无效。",
        "分頁參數無效。"
    ),
    InvalidLanguage => (
        "invalid_language", 400,
        "Choose a supported interface language.",
        "请选择支持的界面语言。",
        "請選擇支援的介面語言。"
    ),
    TimezoneInvalid => (
        "timezone_invalid", 400,
        "Choose a valid timezone.",
        "请选择有效的时区。",
        "請選擇有效的時區。"
    ),
    Unauthenticated => (
        "unauthenticated", 401,
        "Please sign in again.",
        "请重新登录。",
        "請重新登入。"
    ),
    InvalidCredentials => (
        "invalid_credentials", 401,
        "The username or password is incorrect.",
        "账号或密码不正确。",
        "帳號或密碼不正確。"
    ),
    LoginFailed => (
        "login_failed", 500,
        "Sign-in could not be completed. Please try again.",
        "无法完成登录，请重试。",
        "無法完成登入，請重試。"
    ),
    AccountDisabled => (
        "account_disabled", 403,
        "This account has been disabled.",
        "此账号已停用。",
        "此帳號已停用。"
    ),
    AccountBusy => (
        "account_busy", 409,
        "This account has active requests, queued turns, or live Computer work. Wait for them to finish and try again.",
        "此账号仍有正在进行的请求、排队任务或电脑操作，请等待完成后重试。",
        "此帳號仍有進行中的請求、排隊任務或電腦操作，請等待完成後重試。"
    ),
    Forbidden => (
        "forbidden", 403,
        "You do not have access to this content.",
        "无法访问此内容。",
        "無法存取此內容。"
    ),
    AdminRequired => (
        "admin_required", 403,
        "Administrator access is required.",
        "需要管理员权限。",
        "需要管理員權限。"
    ),
    NotFound => (
        "not_found", 404,
        "The requested item could not be found.",
        "未找到请求的内容。",
        "找不到請求的內容。"
    ),
    MethodNotAllowed => (
        "method_not_allowed", 405,
        "This method is not allowed.",
        "不支持此请求方法。",
        "不支援此請求方法。"
    ),
    Conflict => (
        "conflict", 409,
        "This action conflicts with the current state. Refresh and try again.",
        "当前状态发生冲突，请刷新后重试。",
        "目前狀態發生衝突，請重新整理後重試。"
    ),
    PayloadTooLarge => (
        "payload_too_large", 413,
        "The request payload is too large.",
        "请求内容过大。",
        "請求內容過大。"
    ),
    UnsupportedMediaType => (
        "unsupported_media_type", 415,
        "This media type is not supported.",
        "不支持此媒体类型。",
        "不支援此媒體類型。"
    ),
    RateLimited => (
        "rate_limited", 429,
        "Too many requests. Please wait a moment and try again.",
        "请求过于频繁，请稍后再试。",
        "請求過於頻繁，請稍後再試。"
    ),
    ServiceUnavailable => (
        "service_unavailable", 503,
        "The service is temporarily unavailable. Please try again.",
        "服务暂时不可用，请稍后重试。",
        "服務暫時無法使用，請稍後重試。"
    ),
    WebsocketRequired => (
        "websocket_required", 426,
        "A WebSocket connection is required.",
        "需要 WebSocket 连接。",
        "需要 WebSocket 連線。"
    ),
    RequestFailed => (
        "request_failed", 500,
        "The request could not be completed.",
        "请求未能完成。",
        "請求未能完成。"
    ),

    // ── Users & Accounts ──────────────────────────────────────────────────────
    UserNotFound => (
        "user_not_found", 404,
        "The user could not be found.",
        "未找到该用户。",
        "找不到該使用者。"
    ),
    UserFieldsRequired => (
        "user_fields_required", 400,
        "Enter a username and display name.",
        "请填写用户名和显示名称。",
        "請填寫使用者名稱和顯示名稱。"
    ),
    UsernameImmutable => (
        "username_immutable", 400,
        "Usernames cannot be changed.",
        "用户名不可修改。",
        "使用者名稱不可變更。"
    ),
    UsernameReserved => (
        "username_reserved", 400,
        "This username is reserved.",
        "该用户名不可用。",
        "此使用者名稱為保留名稱。"
    ),
    PasswordTooShort => (
        "password_too_short", 400,
        "Password must be at least 8 characters.",
        "密码长度至少需要 8 个字符。",
        "密碼長度至少需要 8 個字元。"
    ),
    PasswordTooLong => (
        "password_too_long", 400,
        "Password is too long.",
        "密码过长。",
        "密碼過長。"
    ),
    LastAdminRequired => (
        "last_admin_required", 409,
        "At least one enabled administrator account is required.",
        "至少需要保留一个启用的管理员账号。",
        "至少需要保留一個啟用的管理員帳號。"
    ),
    UserDeleteSelf => (
        "user_delete_self", 409,
        "You cannot delete your own account while signed in.",
        "不能删除当前正在登录的账号。",
        "無法刪除目前正在登入的帳號。"
    ),
    UserDeleteFailed => (
        "user_delete_failed", 500,
        "The account could not be deleted completely. Try again after resolving the remaining resources.",
        "未能完整删除此账号，请清理残留资源后重试。",
        "未能完整刪除此帳號，請清理殘留資源後重試。"
    ),

    // ── Threads, Messages & Runs ──────────────────────────────────────────────
    ThreadBusy => (
        "thread_busy", 409,
        "This conversation already has an active run.",
        "当前对话已有正在进行的任务。",
        "目前對話已有進行中的任務。"
    ),
    InvalidTitle => (
        "invalid_title", 400,
        "Enter a valid title within the length limit.",
        "请输入长度合适的有效标题。",
        "請輸入長度合適的有效標題。"
    ),
    MessageRequired => (
        "message_required", 400,
        "Enter a message or attach a file.",
        "请输入消息或添加附件。",
        "請輸入訊息或新增附件。"
    ),
    ReplyRequired => (
        "reply_required", 400,
        "Enter a reply before continuing.",
        "请先输入回复内容。",
        "請先輸入回覆內容。"
    ),
    AttachmentsLimit => (
        "attachments_limit", 400,
        "Too many files attached to one message.",
        "单条消息附加的文件数量超出限制。",
        "單則訊息附加的檔案數量超出限制。"
    ),
    FileRequired => (
        "file_required", 400,
        "Choose a file first.",
        "请选择文件。",
        "請選擇檔案。"
    ),
    EditLatestOnly => (
        "edit_latest_only", 409,
        "Only the latest message can be edited.",
        "只能编辑最新一条消息。",
        "只能編輯最新一則訊息。"
    ),
    EditRetryConflict => (
        "edit_retry_conflict", 400,
        "Edit and retry cannot be combined in the same request.",
        "不能在同一次请求中同时编辑和重试。",
        "無法在同一請求中同時編輯與重試。"
    ),
    StopBeforeEdit => (
        "stop_before_edit", 409,
        "Stop the active run before editing or retrying.",
        "请先停止当前任务，再进行编辑或重试。",
        "請先停止目前任務，再進行編輯或重試。"
    ),
    QueuedInputStarted => (
        "queued_input_started", 409,
        "This queued message has already started.",
        "这条排队消息已经开始处理。",
        "這則排隊訊息已經開始處理。"
    ),
    RunNotWaiting => (
        "run_not_waiting", 409,
        "This run is no longer waiting for input.",
        "当前任务已不再等待输入。",
        "目前任務已不再等待輸入。"
    ),
    RunNotSteerable => (
        "run_not_steerable", 409,
        "This run cannot accept new instructions right now.",
        "当前任务暂时无法接受新的补充指令。",
        "目前任務暫時無法接受新的補充指令。"
    ),
    InstructionInvalid => (
        "instruction_invalid", 400,
        "Enter a valid instruction within the length limit.",
        "请输入长度合适的有效指令。",
        "請輸入長度合適的有效指令。"
    ),
    InstructionConflict => (
        "instruction_conflict", 409,
        "This instruction was already submitted.",
        "这条补充指令已提交。",
        "這則補充指令已提交。"
    ),
    InstructionLimit => (
        "instruction_limit", 429,
        "Too many instructions are queued for this run.",
        "当前任务的补充指令数量已达上限。",
        "目前任務的補充指令數量已達上限。"
    ),
    RunFailed => (
        "run_failed", 500,
        "The run failed before completing.",
        "任务在完成前失败。",
        "任務在完成前失敗。"
    ),
    RunInterrupted => (
        "run_interrupted", 500,
        "The run was interrupted when the service restarted.",
        "服务重启导致任务中断。",
        "服務重新啟動導致任務中斷。"
    ),
    RunTimeout => (
        "run_timeout", 504,
        "The run timed out before completing.",
        "任务超时未完成。",
        "任務逾時未完成。"
    ),
    RunSaveFailed => (
        "run_save_failed", 500,
        "Could not save the run state.",
        "无法保存任务状态。",
        "無法儲存任務狀態。"
    ),
    InvalidRunStatus => (
        "invalid_run_status", 400,
        "The run status filter is not valid.",
        "任务状态筛选条件无效。",
        "任務狀態篩選條件無效。"
    ),
    ConversationStorageFailed => (
        "conversation_storage_failed", 500,
        "Could not save conversation data.",
        "无法保存对话数据。",
        "無法儲存對話資料。"
    ),
    ContextReadFailed => (
        "context_read_failed", 500,
        "Could not read conversation history.",
        "无法读取对话上下文。",
        "無法讀取對話上下文。"
    ),
    RunnerUnconfigured => (
        "runner_unconfigured", 503,
        "No agent runner is configured.",
        "尚未配置智能体运行器。",
        "尚未設定智慧體執行器。"
    ),
    SearchTooLong => (
        "search_too_long", 400,
        "The search query is too long.",
        "搜索内容过长。",
        "搜尋內容過長。"
    ),

    // ── Assistants, Bots & Groups ─────────────────────────────────────────────
    InvalidBot => (
        "invalid_bot", 400,
        "Enter a Bot name and keep its description and instructions within their limits.",
        "请填写 Bot 名称，并缩短超出限制的简介或指令。",
        "請填寫 Bot 名稱，並縮短超出限制的簡介或指令。"
    ),
    BotModelManaged => (
        "bot_model_managed", 400,
        "An administrator sets the model and reasoning effort for Bots.",
        "Bot 的模型和推理强度由管理员统一设置。",
        "Bot 的模型和推理強度由管理員統一設定。"
    ),
    BotEffortRequiresModel => (
        "bot_effort_requires_model", 400,
        "Choose a Bot model before setting its reasoning effort.",
        "请先选择 Bot 模型，再设置推理强度。",
        "請先選擇 Bot 模型，再設定推理強度。"
    ),
    BotModelInvalid => (
        "bot_model_invalid", 400,
        "Choose an available chat model for Bots.",
        "请为 Bot 选择一个可用的聊天模型。",
        "請為 Bot 選擇一個可用的聊天模型。"
    ),
    BotChanged => (
        "bot_changed", 409,
        "This Bot changed. Refresh its settings and try again.",
        "这个 Bot 已有更新，请刷新设置后重试。",
        "這個 Bot 已有更新，請重新整理設定後再試。"
    ),
    InvalidBotMemory => (
        "invalid_bot_memory", 400,
        "A Bot memory needs a bounded statement from its own chat.",
        "Bot 记忆需要引用自己聊天中的用户原话。",
        "Bot 記憶需要引用自己聊天中的使用者原話。"
    ),
    InvalidBotDecision => (
        "invalid_bot_decision", 400,
        "Choose one of the available responses.",
        "请选择一项可用答复。",
        "請選擇一項可用答覆。"
    ),
    InvalidBotMessage => (
        "invalid_bot_message", 400,
        "Choose another Bot and enter a message within the limit.",
        "请选择其他 Bot，并输入长度合适的消息。",
        "請選擇其他 Bot，並輸入長度合適的訊息。"
    ),
    BotMessagePending => (
        "bot_message_pending", 409,
        "This Bot is still working on the earlier request.",
        "这个 Bot 仍在处理上一条请求。",
        "這個 Bot 仍在處理上一則請求。"
    ),
    InvalidBotGroup => (
        "invalid_bot_group", 400,
        "Name the group and select between two and ten active Bots.",
        "请填写群聊名称，并选择 2 至 10 个启用的 Bot。",
        "請填寫群組名稱，並選擇 2 至 10 個啟用的 Bot。"
    ),
    BotSendFollowup => (
        "bot_send_followup", 400,
        "Send a follow-up in the Bot chat.",
        "请在 Bot 聊天中发送后续消息。",
        "請在 Bot 聊天中傳送後續訊息。"
    ),

    // ── Projects & Memories ───────────────────────────────────────────────────
    ProjectInvalid => (
        "project_invalid", 400,
        "Check the project name and instructions length.",
        "项目名称或说明长度不正确。",
        "專案名稱或說明長度不正確。"
    ),
    MemoryAdmissionRequired => (
        "memory_admission_required", 400,
        "Choose a valid memory admission level.",
        "请选择有效的记忆准入级别。",
        "請選擇有效的記憶准入級別。"
    ),
    MemoryChanged => (
        "memory_changed", 409,
        "This memory changed. Refresh and try again.",
        "这条记忆已更新，请刷新后重试。",
        "這則記憶已更新，請重新整理後重試。"
    ),
    MemoryContentInvalid => (
        "memory_content_invalid", 400,
        "Enter memory text within the length limit.",
        "请输入长度合适的记忆内容。",
        "請輸入長度合適的記憶內容。"
    ),
    MemoryDeleted => (
        "memory_deleted", 410,
        "This memory was deleted.",
        "这条记忆已被删除。",
        "這則記憶已被刪除。"
    ),
    MemoryKindInvalid => (
        "memory_kind_invalid", 400,
        "Choose a supported memory kind.",
        "请选择支持的记忆类型。",
        "請選擇支援的記憶類型。"
    ),
    MemorySourceInvalid => (
        "memory_source_invalid", 400,
        "The memory source is not valid.",
        "记忆来源无效。",
        "記憶來源無效。"
    ),

    // ── Routines (Unified Schedules & Bot Routines) ───────────────────────────
    RoutineFieldsRequired => (
        "routine_fields_required", 400,
        "Enter a routine name and prompt.",
        "请填写例行任务名称和提示词。",
        "請填寫例行任務名稱和提示詞。"
    ),
    RoutineRecurrenceInvalid => (
        "routine_recurrence_invalid", 400,
        "Choose a supported routine schedule.",
        "请选择支持的重复方式。",
        "請選擇支援的重複方式。"
    ),
    RoutineIntervalInvalid => (
        "routine_interval_invalid", 400,
        "Choose a valid interval in minutes.",
        "请填写有效的分钟间隔。",
        "請填寫有效的分鐘間隔。"
    ),
    RoutineTimeRequired => (
        "routine_time_required", 400,
        "Choose a time of day for this routine.",
        "请为该例行任务选择执行时间。",
        "請為此例行任務選擇執行時間。"
    ),
    RoutineTimeInvalid => (
        "routine_time_invalid", 400,
        "Enter a valid HH:MM time.",
        "请输入有效的 HH:MM 时间。",
        "請輸入有效的 HH:MM 時間。"
    ),
    RoutineWeekdaysRequired => (
        "routine_weekdays_required", 400,
        "Choose at least one weekday.",
        "请至少选择一天。",
        "請至少選擇一天。"
    ),
    RoutineWeekdayInvalid => (
        "routine_weekday_invalid", 400,
        "Choose valid weekdays (1-7).",
        "请选择有效的星期（1-7）。",
        "請選擇有效的星期（1-7）。"
    ),
    RoutineFutureRequired => (
        "routine_future_required", 400,
        "Choose a future time for a one-time routine.",
        "单次例行任务需要选择未来的时间。",
        "單次例行任務需要選擇未來的時間。"
    ),
    RoutinePreviousRunning => (
        "routine_previous_running", 409,
        "The previous run of this routine is still in progress.",
        "该例行任务的上一次执行仍在进行中。",
        "此例行任務的上一次執行仍在進行中。"
    ),
    RoutineExecutionFailed => (
        "routine_execution_failed", 500,
        "The routine could not be started.",
        "无法启动该例行任务。",
        "無法啟動此例行任務。"
    ),

    // ── Providers & Models ────────────────────────────────────────────────────
    ProviderConfigurationInvalid => (
        "provider_configuration_invalid", 400,
        "Check the provider URL and settings.",
        "请检查模型服务商的地址与配置。",
        "請檢查模型服務商的位址與設定。"
    ),
    ProviderProtocolInvalid => (
        "provider_protocol_invalid", 400,
        "Choose a supported provider protocol.",
        "请选择支持的协议类型。",
        "請選擇支援的協定類型。"
    ),
    ProviderDisabled => (
        "provider_disabled", 400,
        "This model's provider is not enabled.",
        "当前模型的服务尚未启用。",
        "目前模型的服務尚未啟用。"
    ),
    ProviderConnectionFailed => (
        "provider_connection_failed", 502,
        "Could not connect to the provider.",
        "无法连接到模型服务商。",
        "無法連線到模型服務商。"
    ),
    ProviderRequestFailed => (
        "provider_request_failed", 502,
        "The provider request failed.",
        "模型服务商请求失败。",
        "模型服務商請求失敗。"
    ),
    ProviderModelListRejected => (
        "provider_model_list_rejected", 502,
        "The provider rejected the model list request (HTTP {status}).",
        "模型服务商拒绝了模型列表请求（HTTP {status}）。",
        "模型服務商拒絕了模型清單請求（HTTP {status}）。"
    ),
    ProviderSyncFailed => (
        "provider_sync_failed", 502,
        "Could not sync models from the provider.",
        "无法从服务商同步模型列表。",
        "無法從服務商同步模型清單。"
    ),
    CatalogUnavailable => (
        "catalog_unavailable", 502,
        "The model capability catalog is temporarily unavailable.",
        "模型能力目录暂时不可用。",
        "模型能力目錄暫時無法使用。"
    ),
    CatalogInvalid => (
        "catalog_invalid", 502,
        "The model capability catalog response is invalid.",
        "模型能力目录响应无效。",
        "模型能力目錄回應無效。"
    ),
    CatalogProviderNotFound => (
        "catalog_provider_not_found", 404,
        "This provider was not found in the capability catalog.",
        "能力目录中没有此服务。",
        "能力目錄中沒有此服務。"
    ),
    CatalogModelNotFound => (
        "catalog_model_not_found", 404,
        "Matching model capabilities were not found.",
        "未找到对应模型能力。",
        "找不到對應的模型能力。"
    ),
    ApiKeyRequired => (
        "api_key_required", 400,
        "Enter an API key for this provider.",
        "请为该服务商填写 API 密钥。",
        "請為此服務商填寫 API 金鑰。"
    ),
    ModelFieldsRequired => (
        "model_fields_required", 400,
        "Enter a model name and remote identifier.",
        "请填写模型名称和远端标识。",
        "請填寫模型名稱和遠端識別碼。"
    ),
    ModelSelectionInvalid => (
        "model_selection_invalid", 400,
        "Choose an available model.",
        "请选择可用的模型。",
        "請選擇可用的模型。"
    ),
    ModelUnavailable => (
        "model_unavailable", 400,
        "The selected model is currently unavailable.",
        "所选模型当前不可用。",
        "所選模型目前無法使用。"
    ),
    ModelKindInvalid => (
        "model_kind_invalid", 400,
        "Choose a supported model kind.",
        "请选择支持的模型类型。",
        "請選擇支援的模型類型。"
    ),
    ModelOrderChanged => (
        "model_order_changed", 409,
        "The model list changed. Reopen model ordering.",
        "模型列表已变化，请重新打开排序。",
        "模型清單已變更，請重新開啟排序。"
    ),
    DefaultChatModelRequired => (
        "default_chat_model_required", 400,
        "Configure an enabled default chat model first.",
        "请先配置并启用一个默认聊天模型。",
        "請先設定並啟用一個預設聊天模型。"
    ),
    ReasoningUnsupported => (
        "reasoning_unsupported", 400,
        "This model does not support the selected reasoning level.",
        "当前模型不支持该思考程度。",
        "目前模型不支援此思考程度。"
    ),
    ReasoningBudgetInvalid => (
        "reasoning_budget_invalid", 400,
        "The reasoning token budget is outside this model's allowed range.",
        "思考预算超出该模型允许的范围。",
        "思考預算超出此模型允許的範圍。"
    ),
    HistoryRequiresVision => (
        "history_requires_vision", 400,
        "This conversation contains images. Choose a model that supports images, or start a new conversation.",
        "此对话包含图像，请选择支持图像的模型，或新建对话。",
        "此對話包含圖片，請選擇支援圖片的模型，或建立新對話。"
    ),
    HistoryRequiresTools => (
        "history_requires_tools", 400,
        "This conversation contains tool calls. Choose a model that supports tools, or start a new conversation.",
        "此对话包含工具操作，请选择支持工具的模型，或新建对话。",
        "此對話包含工具操作，請選擇支援工具的模型，或建立新對話。"
    ),
    ModelAuthentication => (
        "model_authentication", 502,
        "The model provider rejected the API credentials.",
        "模型服务商拒绝了凭据认证。",
        "模型服務商拒絕了憑證驗證。"
    ),
    ModelBilling => (
        "model_billing", 502,
        "The model provider reported a billing or quota limit.",
        "模型服务商返回额度或计费限制。",
        "模型服務商回傳額度或計費限制。"
    ),
    ModelPermission => (
        "model_permission", 502,
        "The account does not have permission to use this model.",
        "当前凭据无权访问此模型。",
        "目前憑證無權存取此模型。"
    ),
    ModelRateLimit => (
        "model_rate_limit", 429,
        "The model provider rate-limited this request. Try again shortly.",
        "模型服务商限流，请稍后重试。",
        "模型服務商限流，請稍後重試。"
    ),
    ModelContext => (
        "model_context", 400,
        "The conversation exceeds this model's context limit.",
        "对话内容超出该模型的上下文长度限制。",
        "對話內容超出此模型的上下文長度限制。"
    ),
    ModelOutputLimit => (
        "model_output_limit", 502,
        "The response reached the model's output limit.",
        "回复已达到模型的输出上限。",
        "回覆已達到模型的輸出上限。"
    ),
    ModelContentFilter => (
        "model_content_filter", 400,
        "The model provider blocked the response under its content policy.",
        "模型服务商的内容策略拦截了此次回复。",
        "模型服務商的內容策略攔截了此次回覆。"
    ),
    ModelConnection => (
        "model_connection", 502,
        "The connection to the model provider was lost.",
        "与模型服务商的连接中断。",
        "與模型服務商的連線中斷。"
    ),
    ModelStream => (
        "model_stream", 502,
        "The model response stream ended unexpectedly.",
        "模型响应流异常中断。",
        "模型回應串流異常中斷。"
    ),
    ModelToolProtocol => (
        "model_tool_protocol", 502,
        "The model returned an invalid tool call.",
        "模型返回了无效的工具调用。",
        "模型回傳了無效的工具呼叫。"
    ),

    // ── Computer, Workspace & Plugins ─────────────────────────────────────────
    ComputerUnavailable => (
        "computer_unavailable", 503,
        "The Computer workspace is currently unavailable.",
        "电脑工作区当前不可用。",
        "電腦工作區目前無法使用。"
    ),
    ComputerPermissionRequired => (
        "computer_permission_required", 403,
        "Computer access must be granted before this action can run.",
        "需要授予电脑使用权限后才能执行此操作。",
        "需要授予電腦使用權限後才能執行此操作。"
    ),
    ComputerConnectionFailed => (
        "computer_connection_failed", 502,
        "Could not connect to the Computer workspace.",
        "无法连接到电脑工作区。",
        "無法連線到電腦工作區。"
    ),
    ComputerTakeoverRequired => (
        "computer_takeover_required", 409,
        "Manual browser or desktop verification is required before continuing.",
        "需要人工接管完成验证后才能继续。",
        "需要人工接管完成驗證後才能繼續。"
    ),
    ComputerTakeoverEnded => (
        "computer_takeover_ended", 409,
        "The manual takeover session has ended.",
        "人工接管会话已结束。",
        "人工接管工作階段已結束。"
    ),
    ComputerWaitCancelled => (
        "computer_wait_cancelled", 409,
        "Waiting for the Computer workspace was cancelled.",
        "已取消等待电脑工作区。",
        "已取消等待電腦工作區。"
    ),
    PermissionChoiceRequired => (
        "permission_choice_required", 400,
        "Choose a permission option.",
        "请选择权限选项。",
        "請選擇權限選項。"
    ),
    WorkspaceBusy => (
        "workspace_busy", 409,
        "The workspace is busy with active work. Try again shortly.",
        "工作区正忙，请稍后重试。",
        "工作區正忙，請稍後重試。"
    ),
    WorkspaceContractChanged => (
        "workspace_contract_changed", 409,
        "The workspace contract version changed. Restart or recreate the workspace.",
        "工作区协议版本已变更，请重启或重建工作区。",
        "工作區協定版本已變更，請重新啟動或重建工作區。"
    ),
    WorkspaceDeleteFailed => (
        "workspace_delete_failed", 500,
        "Could not reset the Computer workspace completely.",
        "未能完整重置电脑工作区。",
        "未能完整重設電腦工作區。"
    ),
    PluginIdInvalid => (
        "plugin_id_invalid", 400,
        "Plugin IDs must be lowercase letters, numbers, hyphens, or underscores.",
        "插件 ID 只能包含小写字母、数字、连字符或下划线。",
        "外掛 ID 只能包含小寫字母、數字、連字號或底線。"
    ),
    PluginNameInvalid => (
        "plugin_name_invalid", 400,
        "Enter a valid plugin name.",
        "请输入有效的插件名称。",
        "請輸入有效的外掛名稱。"
    ),
    PluginLocked => (
        "plugin_locked", 403,
        "This plugin is managed by an administrator.",
        "此插件由管理员锁定配置。",
        "此外掛由管理員鎖定設定。"
    ),
    PluginUnavailable => (
        "plugin_unavailable", 404,
        "This plugin is not available.",
        "此插件不可用。",
        "此外掛無法使用。"
    ),

    // ── Speech, Search, Images & Updates ──────────────────────────────────────
    SpeechUnavailable => (
        "speech_unavailable", 503,
        "Speech services are not enabled.",
        "语音服务尚未启用。",
        "語音服務尚未啟用。"
    ),
    SpeechRecordingRequired => (
        "speech_recording_required", 400,
        "Provide an audio recording.",
        "请提供录音文件。",
        "請提供錄音檔案。"
    ),
    SpeechRecordingFormatInvalid => (
        "speech_recording_format_invalid", 400,
        "This audio recording format is not supported.",
        "不支持此录音格式。",
        "不支援此錄音格式。"
    ),
    SpeechRecordingTooLarge => (
        "speech_recording_too_large", 413,
        "Audio recording exceeds the {max} limit.",
        "录音大小超出 {max} 限制。",
        "錄音大小超出 {max} 限制。"
    ),
    SpeechTextInvalid => (
        "speech_text_invalid", 400,
        "Text for read-aloud must be between 1 and {max} characters.",
        "朗读文本长度需在 1 到 {max} 个字符之间。",
        "朗讀文字長度需在 1 到 {max} 個字元之間。"
    ),
    SpeechProviderHttpError => (
        "speech_provider_http_error", 502,
        "The speech provider returned an error (HTTP {status}).",
        "语音服务商返回错误（HTTP {status}）。",
        "語音服務商回傳錯誤（HTTP {status}）。"
    ),
    SpeechSynthesisResponseInvalid => (
        "speech_synthesis_response_invalid", 502,
        "The speech provider did not return valid {format} audio.",
        "语音服务商未返回有效的 {format} 音频。",
        "語音服務商未回傳有效的 {format} 音訊。"
    ),
    SearchDisabled => (
        "search_disabled", 503,
        "Web search is not enabled.",
        "网络搜索尚未启用。",
        "網路搜尋尚未啟用。"
    ),
    SearchHttpError => (
        "search_http_error", 502,
        "The search provider returned an error (HTTP {status}).",
        "搜索服务商返回错误（HTTP {status}）。",
        "搜尋服務商回傳錯誤（HTTP {status}）。"
    ),
    SearchResponseInvalid => (
        "search_response_invalid", 502,
        "The search provider returned invalid results.",
        "搜索服务商返回的结果无效。",
        "搜尋服務商回傳的結果無效。"
    ),
    ImageModelUnconfigured => (
        "image_model_unconfigured", 503,
        "No image generation model is configured.",
        "尚未配置图像生成模型。",
        "尚未設定圖片生成模型。"
    ),
    ImageProviderHttpError => (
        "image_provider_http_error", 502,
        "The image provider returned an error (HTTP {status}).",
        "图像服务商返回错误（HTTP {status}）。",
        "圖片服務商回傳錯誤（HTTP {status}）。"
    ),
    UpdateUnsupported => (
        "update_unsupported", 400,
        "In-place updates are not supported in this deployment.",
        "当前部署不支持在线更新。",
        "目前部署不支援線上更新。"
    ),
    UpdateHttpError => (
        "update_http_error", 502,
        "Could not fetch update metadata (HTTP {status}).",
        "无法获取更新信息（HTTP {status}）。",
        "無法取得更新資訊（HTTP {status}）。"
    ),
    UpdateSchemaChanged => (
        "update_schema_changed", 409,
        "This update requires a database schema migration before restarting.",
        "此更新需要先完成数据库结构变更。",
        "此更新需要先完成資料庫結構變更。"
    ),
}
