//! Three-language localized process, tool, reasoning, instruction, and bot-decision copy.
//!
//! Mirrors `shared/i18n/process.ts` and the decision/approval wording in
//! `shared/botDecisions.ts` & `shared/botMessages.ts` across `en`, `zh-CN`, and `zh-TW`.
//! User content, model output, and raw diagnostics are never used as translation keys.

use ochi_protocol::i18n::Locale;
use serde::{Deserialize, Serialize};

/// Semantic keys for shared process timeline, tool, reasoning, instruction, and bot copy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClientCopyKey {
    // Instructions
    InstructionTitle,
    InstructionReceived,
    InstructionApplied,
    InstructionQueued,
    InstructionNotApplied,
    InstructionUnconfirmed,
    InstructionSyncError,
    InstructionFinished,
    InstructionNotSent,
    InstructionUncertain,
    InstructionTooLong,

    // Scheduling
    ScheduleInvalidDate,
    ScheduleInvalidTimezone,
    ScheduleNonexistentTime,
    ScheduleOnce,
    ScheduleDaily,
    ScheduleWeekly,
    ScheduleInterval,
    ScheduleFrequency,
    ScheduleTime,
    ScheduleTimezone,
    ScheduleIntervalMinutes,

    // Durations
    DurationSeconds,
    DurationMinutesSeconds,
    DurationHoursMinutes,

    // Computer & workspace queues
    ComputerWaiting,
    ComputerPaused,
    ComputerAcquired,
    ComputerTypeText,
    WorkspaceWaiting,
    WorkspacePaused,
    WorkspaceAcquired,
    ComputerAhead,
    ComputerWaited,

    // Misc tool labels
    FileDownloadFile,
    MemoryDelete,

    // Run statuses
    StatusFailed,
    StatusStopped,
    StatusExpired,
    StatusStopping,
    StatusQueued,
    StatusAwaitingPermission,
    StatusAwaitingReply,
    StatusProcessing,
    StatusCompleted,

    // Running tool verbs
    ToolVerbExec,
    ToolVerbGenerateImage,
    ToolVerbFilesList,
    ToolVerbFilesRead,
    ToolVerbFilesWrite,
    ToolVerbFilesCopy,
    ToolVerbPublishFile,
    ToolVerbWebSearch,
    ToolVerbWebFetch,
    ToolVerbIsolatedResearch,
    ToolVerbBrowserGoto,
    ToolVerbBrowserObserve,
    ToolVerbBrowserSnapshot,
    ToolVerbBrowserClick,
    ToolVerbBrowserType,
    ToolVerbBrowserScroll,
    ToolVerbBrowserScreenshot,
    ToolVerbBrowserTabs,
    ToolVerbBrowserSelectTab,
    ToolVerbBrowserUpload,
    ToolVerbBrowserDownload,
    ToolVerbBrowserStatus,
    ToolVerbBrowserResume,
    ToolVerbBrowserAction,
    ToolVerbComputerObserve,
    ToolVerbComputerScreenshot,
    ToolVerbComputerClick,
    ToolVerbComputerType,
    ToolVerbComputerKey,
    ToolVerbComputerScroll,
    ToolVerbComputerMove,
    ToolVerbComputerDrag,
    ToolVerbComputerWindows,
    ToolVerbComputerApps,
    ToolVerbComputerQueue,
    ToolVerbComputerRelease,
    ToolVerbRequestComputerPermission,
    ToolVerbRequestUserInput,
    ToolVerbMemorySearch,
    ToolVerbMemorySave,
    ToolVerbMemoryDelete,
    ToolVerbScheduleList,
    ToolVerbScheduleCreate,
    ToolVerbScheduleUpdate,
    ToolVerbSkillsList,
    ToolVerbSkillsRead,
    ToolVerbSkillsPromote,

    // Finished tool labels
    ToolExec,
    ToolImage,
    ToolFilesList,
    ToolFilesRead,
    ToolFilesWrite,
    ToolFilesCopy,
    ToolPublishFile,
    ToolSearch,
    ToolFetch,
    ToolIsolatedResearch,
    ToolBrowserGoto,
    ToolBrowserObserve,
    ToolBrowserSnapshot,
    ToolBrowserClick,
    ToolBrowserType,
    ToolBrowserScroll,
    ToolBrowserScreenshot,
    ToolBrowserTabs,
    ToolBrowserSelectTab,
    ToolBrowserUpload,
    ToolBrowserStatus,
    ToolBrowserResume,
    ToolBrowserAction,
    ToolComputerObserve,
    ToolComputerScreenshot,
    ToolComputerClick,
    ToolComputerKey,
    ToolComputerScroll,
    ToolComputerMove,
    ToolComputerDrag,
    ToolComputerWindows,
    ToolComputerApps,
    ToolComputerQueue,
    ToolComputerRelease,
    ToolComputerPermission,
    ToolMemorySearch,
    ToolMemorySave,
    ToolScheduleList,
    ToolScheduleCreate,
    ToolScheduleUpdate,
    ToolSkillsList,
    ToolSkillsRead,
    ToolSkillsPromote,
    ToolMcp,
    ToolMcpRunning,
    ToolGeneric,
    ToolGenericRunning,

    // Process headers & groups
    ProcessTitle,
    ProcessWaitComputer,
    ProcessWaitProject,
    ProcessThinking,
    ProcessThought,
    ProcessThoughtFor,
    ProcessReplying,
    ProcessWriting,
    ProcessProcessed,
    ProcessFailedAfter,
    ProcessStoppedAfter,
    ProcessExpiredAfter,
    ProcessStep,
    ProcessSteps,
    ProcessToolCalls,
    ProcessToolFailed,
    ProcessGroupRunning,
    ProcessGroupDone,
    ProcessFamilyTerminal,
    ProcessFamilyFiles,
    ProcessFamilySearch,
    ProcessFamilyBrowser,
    ProcessFamilyComputer,
    ProcessFamilyImage,
    ProcessFamilyTool,
    ProcessFamilyAsk,
    ProcessFetchedWords,

    // Reasoning levels
    ReasoningProviderDefault,
    ReasoningBudgetValue,
    ReasoningLevelOn,
    ReasoningLevelOff,
    ReasoningLevelNone,
    ReasoningLevelMinimal,
    ReasoningLevelLow,
    ReasoningLevelMedium,
    ReasoningLevelHigh,
    ReasoningLevelXhigh,
    ReasoningLevelMax,

    // Bot actions, decisions & approval field labels
    BotActionManageRoutine,
    BotActionProfile,
    BotActionMessageBot,
    BotActionSaveMemory,
    BotActionService,
    BotActionTool,
    BotApproved,
    BotApprovedAction,
    BotDenied,
    BotAllowedOnce,
    BotAllowedChat,
    BotContinued,
    BotStoppedRun,
    BotAnswered,
    BotExpired,
    BotRoutineHeader,
    CommonName,
    BotInstruction,
    BotInstructions,
    BotDescription,
    BotActive,
    BotRoutineMode,
    BotRoutineAlongside,
    BotRoutineQueued,
    BotFieldBot,
    BotFieldId,
    BotFieldVersion,
    BotFieldWeekdays,
    BotFieldOnceAt,
    BotFieldArchived,
    BotFieldMessage,
    BotFieldAttachments,
    BotFieldNote,
    BotFieldQuote,
    BotYes,
    BotNo,
}

const fn pick(
    locale: Locale,
    en: &'static str,
    zh_cn: &'static str,
    zh_tw: &'static str,
) -> &'static str {
    match locale {
        Locale::En => en,
        Locale::ZhCn => zh_cn,
        Locale::ZhTw => zh_tw,
    }
}

/// Returns the static localized template string for `key` in `locale`.
///
/// For English plural-sensitive keys (`ComputerAhead`, `ProcessToolCalls`,
/// `ProcessGroupDone`), use [`format_count`] instead.
#[allow(clippy::match_same_arms)]
pub fn copy_template(locale: Locale, key: ClientCopyKey) -> &'static str {
    use ClientCopyKey as K;
    match key {
        K::InstructionTitle => pick(locale, "Additional instructions", "补充要求", "補充要求"),
        K::InstructionReceived => pick(locale, "Received", "已接收", "已接收"),
        K::InstructionApplied => pick(locale, "Applied", "已应用", "已套用"),
        K::InstructionQueued => pick(locale, "Queued", "已排队", "已排隊"),
        K::InstructionNotApplied => pick(locale, "Not applied", "未应用", "未套用"),
        K::InstructionUnconfirmed => pick(
            locale,
            "Cannot confirm right now",
            "暂时无法确认",
            "暫時無法確認",
        ),
        K::InstructionSyncError => pick(
            locale,
            "Additional instruction status cannot sync right now",
            "补充状态暂时无法同步",
            "補充狀態暫時無法同步",
        ),
        K::InstructionFinished => pick(
            locale,
            "The task ended or the additional instructions were not received",
            "任务已结束或补充未被接收",
            "工作已結束或未收到補充要求",
        ),
        K::InstructionNotSent => pick(
            locale,
            "Additional instructions were not sent",
            "补充未发送",
            "補充未傳送",
        ),
        K::InstructionUncertain => pick(
            locale,
            "Cannot confirm the additional instructions right now",
            "补充要求暂时无法确认",
            "補充要求暫時無法確認",
        ),
        K::InstructionTooLong => pick(
            locale,
            "Additional instructions are too long",
            "补充要求太长",
            "補充要求太長",
        ),

        K::ScheduleInvalidDate => pick(
            locale,
            "Invalid date or time",
            "日期或时间无效",
            "日期或時間無效",
        ),
        K::ScheduleInvalidTimezone => pick(locale, "Invalid time zone", "时区无效", "時區無效"),
        K::ScheduleNonexistentTime => pick(
            locale,
            "This time does not exist in the selected time zone",
            "此时间在所选时区不存在",
            "此時間在所選時區不存在",
        ),
        K::ScheduleOnce => pick(locale, "Once", "单次", "單次"),
        K::ScheduleDaily => pick(locale, "Daily", "每天", "每天"),
        K::ScheduleWeekly => pick(locale, "Weekly", "每周", "每週"),
        K::ScheduleInterval => pick(locale, "Interval", "定时间隔", "定時間隔"),
        K::ScheduleFrequency => pick(locale, "Frequency", "频率", "頻率"),
        K::ScheduleTime => pick(locale, "Time", "时间", "時間"),
        K::ScheduleTimezone => pick(locale, "Time zone", "时区", "時區"),
        K::ScheduleIntervalMinutes => {
            pick(locale, "Interval (minutes)", "间隔（分钟）", "間隔（分鐘）")
        }

        K::DurationSeconds => pick(locale, "{seconds}s", "{seconds} 秒", "{seconds} 秒"),
        K::DurationMinutesSeconds => pick(
            locale,
            "{minutes}m {seconds}s",
            "{minutes} 分 {seconds} 秒",
            "{minutes} 分 {seconds} 秒",
        ),
        K::DurationHoursMinutes => pick(
            locale,
            "{hours}h {minutes}m",
            "{hours} 小时 {minutes} 分",
            "{hours} 小時 {minutes} 分",
        ),

        K::ComputerWaiting => pick(locale, "Waiting for computer", "等待电脑", "等待電腦"),
        K::ComputerPaused => pick(
            locale,
            "Computer wait paused",
            "已暂停等待电脑",
            "已暫停等待電腦",
        ),
        K::ComputerAcquired => pick(locale, "Computer ready", "电脑已就绪", "電腦已就緒"),
        K::ComputerTypeText => pick(locale, "Type text", "输入文字", "輸入文字"),
        K::WorkspaceWaiting => pick(
            locale,
            "Waiting for workspace",
            "等待工作空间",
            "等待工作空間",
        ),
        K::WorkspacePaused => pick(
            locale,
            "Workspace wait paused",
            "已暂停等待工作空间",
            "已暫停等待工作空間",
        ),
        K::WorkspaceAcquired => pick(
            locale,
            "Workspace ready",
            "工作空间已就绪",
            "工作空間已就緒",
        ),
        K::ComputerAhead => pick(
            locale,
            "{count} requests ahead",
            "前方 {count} 项",
            "前方 {count} 項",
        ),
        K::ComputerWaited => pick(
            locale,
            "Waited {duration}",
            "已等待 {duration}",
            "已等待 {duration}",
        ),

        K::FileDownloadFile => pick(locale, "Download file", "下载文件", "下載檔案"),
        K::MemoryDelete => pick(locale, "Delete memory", "删除记忆", "刪除記憶"),

        K::StatusFailed => pick(locale, "Incomplete", "未完成", "未完成"),
        K::StatusStopped => pick(locale, "Stopped", "已停止", "已停止"),
        K::StatusExpired => pick(locale, "Expired", "已失效", "已失效"),
        K::StatusStopping => pick(locale, "Stopping", "正在停止", "正在停止"),
        K::StatusQueued => pick(locale, "Queued", "排队中", "排隊中"),
        K::StatusAwaitingPermission => pick(locale, "Awaiting permission", "等待授权", "等待授權"),
        K::StatusAwaitingReply => pick(locale, "Awaiting reply", "等待回复", "等待回覆"),
        K::StatusProcessing => pick(locale, "Working", "正在处理", "正在處理"),
        K::StatusCompleted => pick(locale, "Completed", "已完成", "已完成"),

        K::ToolVerbExec => pick(locale, "Running a command", "正在运行命令", "正在執行指令"),
        K::ToolVerbGenerateImage => pick(
            locale,
            "Generating an image",
            "正在生成图片",
            "正在產生圖片",
        ),
        K::ToolVerbFilesList => pick(locale, "Browsing files", "正在浏览目录", "正在瀏覽目錄"),
        K::ToolVerbFilesRead => pick(locale, "Reading a file", "正在读取文件", "正在讀取檔案"),
        K::ToolVerbFilesWrite => pick(locale, "Writing a file", "正在写入文件", "正在寫入檔案"),
        K::ToolVerbFilesCopy => pick(locale, "Copying a file", "正在复制文件", "正在複製檔案"),
        K::ToolVerbPublishFile => pick(locale, "Publishing a file", "正在发布文件", "正在發布檔案"),
        K::ToolVerbWebSearch => pick(locale, "Searching the web", "正在搜索", "正在搜尋"),
        K::ToolVerbWebFetch => pick(locale, "Reading a page", "正在读取网页", "正在讀取網頁"),
        K::ToolVerbIsolatedResearch => pick(
            locale,
            "Researching in isolation",
            "正在独立调研",
            "正在獨立研究",
        ),
        K::ToolVerbBrowserGoto => pick(locale, "Opening a page", "正在打开网页", "正在開啟網頁"),
        K::ToolVerbBrowserObserve => pick(
            locale,
            "Looking at the page",
            "正在查看页面",
            "正在查看頁面",
        ),
        K::ToolVerbBrowserSnapshot => {
            pick(locale, "Capturing the page", "正在抓取页面", "正在擷取頁面")
        }
        K::ToolVerbBrowserClick => pick(
            locale,
            "Clicking an element",
            "正在点击元素",
            "正在點擊元素",
        ),
        K::ToolVerbBrowserType => pick(locale, "Typing text", "正在输入文字", "正在輸入文字"),
        K::ToolVerbBrowserScroll => {
            pick(locale, "Scrolling the page", "正在滚动页面", "正在捲動頁面")
        }
        K::ToolVerbBrowserScreenshot => pick(locale, "Taking a screenshot", "正在截图", "正在截圖"),
        K::ToolVerbBrowserTabs => pick(locale, "Listing tabs", "正在列出标签页", "正在列出分頁"),
        K::ToolVerbBrowserSelectTab => {
            pick(locale, "Switching tabs", "正在切换标签页", "正在切換分頁")
        }
        K::ToolVerbBrowserUpload => {
            pick(locale, "Uploading a file", "正在上传文件", "正在上傳檔案")
        }
        K::ToolVerbBrowserDownload => {
            pick(locale, "Downloading a file", "正在下载文件", "正在下載檔案")
        }
        K::ToolVerbBrowserStatus => pick(
            locale,
            "Checking the browser",
            "正在检查浏览器",
            "正在檢查瀏覽器",
        ),
        K::ToolVerbBrowserResume => pick(
            locale,
            "Waiting for you to sign in",
            "等待你完成登录",
            "等待你完成登入",
        ),
        K::ToolVerbBrowserAction => pick(
            locale,
            "Operating the browser",
            "正在操作浏览器",
            "正在操作瀏覽器",
        ),
        K::ToolVerbComputerObserve => pick(
            locale,
            "Looking at the desktop",
            "正在观察桌面",
            "正在觀察桌面",
        ),
        K::ToolVerbComputerScreenshot => {
            pick(locale, "Taking a screenshot", "正在截图", "正在截圖")
        }
        K::ToolVerbComputerClick => pick(locale, "Clicking", "正在点击", "正在點擊"),
        K::ToolVerbComputerType => pick(locale, "Typing text", "正在输入文字", "正在輸入文字"),
        K::ToolVerbComputerKey => pick(locale, "Pressing keys", "正在按键", "正在按鍵"),
        K::ToolVerbComputerScroll => pick(locale, "Scrolling", "正在滚动", "正在捲動"),
        K::ToolVerbComputerMove => {
            pick(locale, "Moving the pointer", "正在移动指针", "正在移動游標")
        }
        K::ToolVerbComputerDrag => pick(locale, "Dragging", "正在拖动", "正在拖曳"),
        K::ToolVerbComputerWindows => {
            pick(locale, "Listing windows", "正在列出窗口", "正在列出視窗")
        }
        K::ToolVerbComputerApps => pick(locale, "Listing apps", "正在列出应用", "正在列出應用程式"),
        K::ToolVerbComputerQueue => pick(
            locale,
            "Waiting for the desktop",
            "正在排队等待桌面",
            "正在排隊等待桌面",
        ),
        K::ToolVerbComputerRelease => pick(
            locale,
            "Releasing the desktop",
            "正在归还桌面",
            "正在歸還桌面",
        ),
        K::ToolVerbRequestComputerPermission => pick(
            locale,
            "Waiting for your approval",
            "等待你的授权",
            "等待你的授權",
        ),
        K::ToolVerbRequestUserInput => pick(
            locale,
            "Waiting for your answer",
            "等待你的回答",
            "等待你的回答",
        ),
        K::ToolVerbMemorySearch => pick(locale, "Searching memory", "正在查询记忆", "正在查詢記憶"),
        K::ToolVerbMemorySave => pick(locale, "Saving to memory", "正在保存记忆", "正在儲存記憶"),
        K::ToolVerbMemoryDelete => {
            pick(locale, "Deleting a memory", "正在删除记忆", "正在刪除記憶")
        }
        K::ToolVerbScheduleList => pick(
            locale,
            "Listing scheduled tasks",
            "正在查看定时任务",
            "正在查看排程工作",
        ),
        K::ToolVerbScheduleCreate => pick(
            locale,
            "Creating a scheduled task",
            "正在创建定时任务",
            "正在建立排程工作",
        ),
        K::ToolVerbScheduleUpdate => pick(
            locale,
            "Updating a scheduled task",
            "正在更新定时任务",
            "正在更新排程工作",
        ),
        K::ToolVerbSkillsList => pick(locale, "Listing skills", "正在查看技能", "正在查看技能"),
        K::ToolVerbSkillsRead => pick(locale, "Reading a skill", "正在读取技能", "正在讀取技能"),
        K::ToolVerbSkillsPromote => pick(locale, "Saving a skill", "正在保存技能", "正在儲存技能"),

        K::ToolExec => pick(locale, "Run code", "运行代码", "執行程式碼"),
        K::ToolImage => pick(locale, "Generate image", "生成图片", "產生圖片"),
        K::ToolFilesList => pick(locale, "Browse files", "浏览文件", "瀏覽檔案"),
        K::ToolFilesRead => pick(locale, "Read file", "读取文件", "讀取檔案"),
        K::ToolFilesWrite => pick(locale, "Write file", "写入文件", "寫入檔案"),
        K::ToolFilesCopy => pick(locale, "Transfer file", "传输文件", "傳輸檔案"),
        K::ToolPublishFile => pick(locale, "Deliver file", "交付文件", "交付檔案"),
        K::ToolSearch => pick(locale, "Search the web", "搜索资料", "搜尋資料"),
        K::ToolFetch => pick(locale, "Read page", "读取网页", "讀取網頁"),
        K::ToolIsolatedResearch => pick(locale, "Isolated research", "独立调研", "獨立研究"),
        K::ToolBrowserGoto => pick(locale, "Open page", "打开网页", "開啟網頁"),
        K::ToolBrowserObserve => pick(locale, "Inspect page", "查看网页", "查看網頁"),
        K::ToolBrowserSnapshot => pick(locale, "Capture page", "抓取页面", "擷取頁面"),
        K::ToolBrowserClick => pick(locale, "Click page", "点击网页", "點擊網頁"),
        K::ToolBrowserType => pick(locale, "Fill page", "填写网页", "填寫網頁"),
        K::ToolBrowserScroll => pick(locale, "Browse page", "浏览网页", "瀏覽網頁"),
        K::ToolBrowserScreenshot => pick(locale, "Capture page", "截取网页", "擷取網頁"),
        K::ToolBrowserTabs => pick(locale, "View tabs", "查看标签页", "查看分頁"),
        K::ToolBrowserSelectTab => pick(locale, "Switch tab", "切换标签页", "切換分頁"),
        K::ToolBrowserUpload => pick(locale, "Upload file", "上传文件", "上傳檔案"),
        K::ToolBrowserStatus => pick(
            locale,
            "View browser status",
            "查看浏览器状态",
            "查看瀏覽器狀態",
        ),
        K::ToolBrowserResume => pick(locale, "Resume browsing", "继续浏览", "繼續瀏覽"),
        K::ToolBrowserAction => pick(locale, "Interact with page", "操作网页", "操作網頁"),
        K::ToolComputerObserve => pick(locale, "Inspect desktop", "查看桌面内容", "查看桌面內容"),
        K::ToolComputerScreenshot => pick(locale, "View computer", "查看电脑", "查看電腦"),
        K::ToolComputerClick => pick(locale, "Click computer", "点击电脑", "點擊電腦"),
        K::ToolComputerKey => pick(locale, "Use keyboard", "操作键盘", "操作鍵盤"),
        K::ToolComputerScroll => pick(locale, "Scroll computer", "滚动电脑", "捲動電腦畫面"),
        K::ToolComputerMove => pick(locale, "Move pointer", "移动指针", "移動指標"),
        K::ToolComputerDrag => pick(locale, "Drag on computer", "拖动电脑", "拖曳電腦畫面"),
        K::ToolComputerWindows => pick(locale, "Switch window", "切换窗口", "切換視窗"),
        K::ToolComputerApps => pick(locale, "Use application", "使用应用", "使用應用程式"),
        K::ToolComputerQueue => pick(locale, "Computer queue", "电脑排队", "電腦排隊"),
        K::ToolComputerRelease => pick(locale, "Release computer", "释放电脑", "釋放電腦"),
        K::ToolComputerPermission => pick(
            locale,
            "Request computer access",
            "请求使用电脑",
            "請求使用電腦",
        ),
        K::ToolMemorySearch => pick(locale, "Find memories", "查找记忆", "尋找記憶"),
        K::ToolMemorySave => pick(locale, "Save memory", "保存记忆", "儲存記憶"),
        K::ToolScheduleList => pick(
            locale,
            "View scheduled tasks",
            "查看定时任务",
            "查看排程工作",
        ),
        K::ToolScheduleCreate => pick(
            locale,
            "Create scheduled task",
            "创建定时任务",
            "建立排程工作",
        ),
        K::ToolScheduleUpdate => pick(
            locale,
            "Update scheduled task",
            "更新定时任务",
            "更新排程工作",
        ),
        K::ToolSkillsList => pick(locale, "Find skills", "查找 Skills", "尋找 Skills"),
        K::ToolSkillsRead => pick(locale, "Read skill", "读取 Skill", "讀取 Skill"),
        K::ToolSkillsPromote => pick(locale, "Save skill", "保存技能", "儲存技能"),
        K::ToolMcp => pick(locale, "MCP · {name}", "MCP · {name}", "MCP · {name}"),
        K::ToolMcpRunning => pick(
            locale,
            "Calling MCP · {name}",
            "正在调用 MCP · {name}",
            "正在呼叫 MCP · {name}",
        ),
        K::ToolGeneric => pick(locale, "Tool call", "工具调用", "工具呼叫"),
        K::ToolGenericRunning => pick(locale, "Calling a tool", "正在调用工具", "正在呼叫工具"),

        K::ProcessTitle => pick(locale, "Process", "处理过程", "處理過程"),
        K::ProcessWaitComputer => pick(locale, "Waiting for computer", "等待电脑", "等待電腦"),
        K::ProcessWaitProject => pick(
            locale,
            "Waiting for project workspace",
            "等待项目工作区",
            "等待專案工作區",
        ),
        K::ProcessThinking => pick(locale, "Thinking", "思考中", "思考中"),
        K::ProcessThought => pick(locale, "Thought", "已思考", "已思考"),
        K::ProcessThoughtFor => pick(
            locale,
            "Thought for {duration}",
            "已思考 {duration}",
            "已思考 {duration}",
        ),
        K::ProcessReplying => pick(locale, "Responding", "正在回复", "正在回覆"),
        K::ProcessWriting => pick(locale, "Writing the reply", "正在撰写回复", "正在撰寫回覆"),
        K::ProcessProcessed => pick(locale, "Processed", "已处理", "已處理"),
        K::ProcessFailedAfter => pick(
            locale,
            "Stopped by an error after {duration}",
            "处理 {duration} 后出错",
            "處理 {duration} 後出錯",
        ),
        K::ProcessStoppedAfter => pick(
            locale,
            "Stopped · processed {duration}",
            "已停止 · 处理了 {duration}",
            "已停止 · 處理了 {duration}",
        ),
        K::ProcessExpiredAfter => pick(
            locale,
            "Expired · processed {duration}",
            "已失效 · 处理了 {duration}",
            "已失效 · 處理了 {duration}",
        ),
        K::ProcessStep => pick(locale, "{count} step", "{count} 个步骤", "{count} 個步驟"),
        K::ProcessSteps => pick(locale, "{count} steps", "{count} 个步骤", "{count} 個步驟"),
        K::ProcessToolCalls => pick(
            locale,
            "{count} tool calls",
            "{count} 个工具调用",
            "{count} 個工具呼叫",
        ),
        K::ProcessToolFailed => pick(locale, "{tool} failed", "{tool}失败", "{tool}失敗"),
        K::ProcessGroupRunning => pick(
            locale,
            "Using tools ({count})",
            "正在使用工具（{count}）",
            "正在使用工具（{count}）",
        ),
        K::ProcessGroupDone => pick(
            locale,
            "Used {count} tools",
            "使用了 {count} 个工具",
            "使用了 {count} 個工具",
        ),
        K::ProcessFamilyTerminal => pick(locale, "Terminal", "终端", "終端機"),
        K::ProcessFamilyFiles => pick(locale, "Files", "文件", "檔案"),
        K::ProcessFamilySearch => pick(locale, "Search", "搜索", "搜尋"),
        K::ProcessFamilyBrowser => pick(locale, "Browser", "浏览器", "瀏覽器"),
        K::ProcessFamilyComputer => pick(locale, "Computer", "Computer", "Computer"),
        K::ProcessFamilyImage => pick(locale, "Images", "图片", "圖片"),
        K::ProcessFamilyTool => pick(locale, "Tools", "工具", "工具"),
        K::ProcessFamilyAsk => pick(locale, "Needs you", "需要你", "需要你"),
        K::ProcessFetchedWords => pick(locale, "{count} words", "{count} 字", "{count} 字"),

        K::ReasoningProviderDefault => pick(locale, "Provider default", "提供商默认", "提供者預設"),
        K::ReasoningBudgetValue => pick(
            locale,
            "Thinking budget · {count} tokens",
            "思考预算 · {count} tokens",
            "思考預算 · {count} tokens",
        ),
        K::ReasoningLevelOn => pick(locale, "On", "开启", "開啟"),
        K::ReasoningLevelOff => pick(locale, "Off", "关闭", "關閉"),
        K::ReasoningLevelNone => pick(locale, "None", "不思考", "不思考"),
        K::ReasoningLevelMinimal => pick(locale, "Minimal", "极少", "極少"),
        K::ReasoningLevelLow => pick(locale, "Low", "低", "低"),
        K::ReasoningLevelMedium => pick(locale, "Medium", "中", "中"),
        K::ReasoningLevelHigh => pick(locale, "High", "高", "高"),
        K::ReasoningLevelXhigh => pick(locale, "Extra high", "极高", "極高"),
        K::ReasoningLevelMax => pick(locale, "Maximum", "最高", "最高"),

        K::BotActionManageRoutine => pick(locale, "change a routine", "修改例程", "修改例程"),
        K::BotActionProfile => pick(locale, "update profile", "更新资料", "更新資料"),
        K::BotActionMessageBot => pick(
            locale,
            "message another Bot",
            "向其他 Bot 发送消息",
            "向其他 Bot 傳送訊息",
        ),
        K::BotActionSaveMemory => pick(locale, "save a memory", "保存记忆", "儲存記憶"),
        K::BotActionService => pick(
            locale,
            "use {service} ({action})",
            "使用 {service}（{action}）",
            "使用 {service}（{action}）",
        ),
        K::BotActionTool => pick(locale, "run {action}", "运行 {action}", "執行 {action}"),
        K::BotApproved => pick(locale, "Approved", "已批准", "已核准"),
        K::BotApprovedAction => pick(
            locale,
            "Approved · {action}",
            "已批准 · {action}",
            "已核准 · {action}",
        ),
        K::BotDenied => pick(locale, "Denied", "已拒绝", "已拒絕"),
        K::BotAllowedOnce => pick(locale, "Allowed once", "已允许一次", "已允許一次"),
        K::BotAllowedChat => pick(
            locale,
            "Allowed for this chat",
            "已允许此对话",
            "已允許此對話",
        ),
        K::BotContinued => pick(
            locale,
            "Checked and continued",
            "已确认并继续",
            "已確認並繼續",
        ),
        K::BotStoppedRun => pick(locale, "Stopped", "已停止", "已停止"),
        K::BotAnswered => pick(
            locale,
            "Answered · {answer}",
            "已回复 · {answer}",
            "已回覆 · {answer}",
        ),
        K::BotExpired => pick(locale, "Expired", "已失效", "已失效"),
        K::BotRoutineHeader => pick(
            locale,
            "Routine · {name} · {time}",
            "例程 · {name} · {time}",
            "例程 · {name} · {time}",
        ),

        K::CommonName => pick(locale, "Name", "名称", "名稱"),
        K::BotInstruction => pick(locale, "Instruction", "指令", "指令"),
        K::BotInstructions => pick(locale, "Instructions", "指令", "指令"),
        K::BotDescription => pick(locale, "Description", "描述", "描述"),
        K::BotActive => pick(locale, "Active", "启用", "啟用"),
        K::BotRoutineMode => pick(locale, "Delivery", "运行方式", "執行方式"),
        K::BotRoutineAlongside => pick(locale, "Alongside chat", "后台运行", "背景執行"),
        K::BotRoutineQueued => pick(locale, "In chat queue", "在对话中排队", "在對話中排隊"),
        K::BotFieldBot => pick(locale, "Bot", "Bot", "Bot"),
        K::BotFieldId => pick(locale, "ID", "ID", "ID"),
        K::BotFieldVersion => pick(locale, "Version", "版本", "版本"),
        K::BotFieldWeekdays => pick(locale, "Weekdays", "星期", "星期"),
        K::BotFieldOnceAt => pick(locale, "Run at", "运行时间", "執行時間"),
        K::BotFieldArchived => pick(locale, "Archived", "已归档", "已封存"),
        K::BotFieldMessage => pick(locale, "Message", "消息", "訊息"),
        K::BotFieldAttachments => pick(locale, "Attachments", "附件", "附件"),
        K::BotFieldNote => pick(locale, "Note", "内容", "內容"),
        K::BotFieldQuote => pick(locale, "Excerpt", "摘录", "摘錄"),
        K::BotYes => pick(locale, "Yes", "是", "是"),
        K::BotNo => pick(locale, "No", "否", "否"),
    }
}

/// Formats a copy key with `{name}` parameter substitution.
pub fn format_copy(locale: Locale, key: ClientCopyKey, params: &[(&str, &str)]) -> String {
    let mut out = copy_template(locale, key).to_owned();
    for (name, value) in params {
        let placeholder = format!("{{{name}}}");
        out = out.replace(&placeholder, value);
    }
    out
}

/// Formats a count-bearing key with English singular/plural handling.
pub fn format_count(locale: Locale, key: ClientCopyKey, count: u64) -> String {
    let template = match (locale, key, count) {
        (Locale::En, ClientCopyKey::ComputerAhead, 1) => "{count} request ahead",
        (Locale::En, ClientCopyKey::ProcessToolCalls, 1) => "{count} tool call",
        (Locale::En, ClientCopyKey::ProcessGroupDone, 1) => "Used {count} tool",
        _ => copy_template(locale, key),
    };
    let formatted_count = format_grouped_u64(count);
    template.replace("{count}", &formatted_count)
}

/// Formats an unsigned integer with ASCII comma thousands separators (`2048` -> `"2,048"`).
pub fn format_grouped_u64(value: u64) -> String {
    let digits = value.to_string();
    let len = digits.len();
    if len <= 3 {
        return digits;
    }
    let mut out = String::with_capacity(len + len / 3);
    for (idx, ch) in digits.chars().enumerate() {
        if idx > 0 && (len - idx).is_multiple_of(3) {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

/// Formats an elapsed duration in milliseconds using the localized compact units.
pub fn format_process_elapsed(milliseconds: u64, locale: Locale) -> String {
    let seconds = milliseconds / 1000;
    if seconds < 60 {
        let secs = seconds.to_string();
        return format_copy(
            locale,
            ClientCopyKey::DurationSeconds,
            &[("seconds", &secs)],
        );
    }
    let minutes = seconds / 60;
    if minutes < 60 {
        let mins = minutes.to_string();
        let secs = (seconds % 60).to_string();
        return format_copy(
            locale,
            ClientCopyKey::DurationMinutesSeconds,
            &[("minutes", &mins), ("seconds", &secs)],
        );
    }
    let hours = (minutes / 60).to_string();
    let mins = (minutes % 60).to_string();
    format_copy(
        locale,
        ClientCopyKey::DurationHoursMinutes,
        &[("hours", &hours), ("minutes", &mins)],
    )
}

/// Localized short weekday name for ISO weekday `1` (Mon) ..= `7` (Sun).
pub const fn iso_weekday_short(day: u8, locale: Locale) -> Option<&'static str> {
    match (locale, day) {
        (Locale::En, 1) => Some("Mon"),
        (Locale::En, 2) => Some("Tue"),
        (Locale::En, 3) => Some("Wed"),
        (Locale::En, 4) => Some("Thu"),
        (Locale::En, 5) => Some("Fri"),
        (Locale::En, 6) => Some("Sat"),
        (Locale::En, 7) => Some("Sun"),
        (Locale::ZhCn, 1) => Some("周一"),
        (Locale::ZhCn, 2) => Some("周二"),
        (Locale::ZhCn, 3) => Some("周三"),
        (Locale::ZhCn, 4) => Some("周四"),
        (Locale::ZhCn, 5) => Some("周五"),
        (Locale::ZhCn, 6) => Some("周六"),
        (Locale::ZhCn, 7) => Some("周日"),
        (Locale::ZhTw, 1) => Some("週一"),
        (Locale::ZhTw, 2) => Some("週二"),
        (Locale::ZhTw, 3) => Some("週三"),
        (Locale::ZhTw, 4) => Some("週四"),
        (Locale::ZhTw, 5) => Some("週五"),
        (Locale::ZhTw, 6) => Some("週六"),
        (Locale::ZhTw, 7) => Some("週日"),
        _ => None,
    }
}
