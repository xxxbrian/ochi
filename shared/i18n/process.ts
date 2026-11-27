import { createTranslator, type MessageParams, type Messages } from "./index";
import { computerQueueWaitMilliseconds, type ComputerQueueProgress } from "../conversation/computerQueue";

const entry = (en: string, zhCN: string, zhTW: string) => ({ en, "zh-CN": zhCN, "zh-TW": zhTW } as const);

const messages = {
  "instruction.title": entry("Additional instructions", "补充要求", "補充要求"),
  "instruction.received": entry("Received", "已接收", "已接收"),
  "instruction.applied": entry("Applied", "已应用", "已套用"),
  "instruction.queued": entry("Queued", "已排队", "已排隊"),
  "instruction.notApplied": entry("Not applied", "未应用", "未套用"),
  "instruction.unconfirmed": entry("Cannot confirm right now", "暂时无法确认", "暫時無法確認"),
  "instruction.syncError": entry("Additional instruction status cannot sync right now", "补充状态暂时无法同步", "補充狀態暫時無法同步"),
  "instruction.finished": entry("The task ended or the additional instructions were not received", "任务已结束或补充未被接收", "工作已結束或未收到補充要求"),
  "instruction.notSent": entry("Additional instructions were not sent", "补充未发送", "補充未傳送"),
  "instruction.uncertain": entry("Cannot confirm the additional instructions right now", "补充要求暂时无法确认", "補充要求暫時無法確認"),
  "instruction.tooLong": entry("Additional instructions are too long", "补充要求太长", "補充要求太長"),

  "schedule.invalidDate": entry("Invalid date or time", "日期或时间无效", "日期或時間無效"),
  "schedule.invalidTimezone": entry("Invalid time zone", "时区无效", "時區無效"),
  "schedule.nonexistentTime": entry("This time does not exist in the selected time zone", "此时间在所选时区不存在", "此時間在所選時區不存在"),

  "duration.seconds": entry("{seconds}s", "{seconds} 秒", "{seconds} 秒"),
  "duration.minutesSeconds": entry("{minutes}m {seconds}s", "{minutes} 分 {seconds} 秒", "{minutes} 分 {seconds} 秒"),
  "duration.hoursMinutes": entry("{hours}h {minutes}m", "{hours} 小时 {minutes} 分", "{hours} 小時 {minutes} 分"),

  "computer.waiting": entry("Waiting for computer", "等待电脑", "等待電腦"),
  "computer.paused": entry("Computer wait paused", "已暂停等待电脑", "已暫停等待電腦"),
  "computer.acquired": entry("Computer ready", "电脑已就绪", "電腦已就緒"),
  "computer.typeText": entry("Type text", "输入文字", "輸入文字"),
  "workspace.waiting": entry("Waiting for workspace", "等待工作空间", "等待工作空間"),
  "workspace.paused": entry("Workspace wait paused", "已暂停等待工作空间", "已暫停等待工作空間"),
  "workspace.acquired": entry("Workspace ready", "工作空间已就绪", "工作空間已就緒"),
  "computer.ahead": {
    en: { one: "{count} request ahead", other: "{count} requests ahead" },
    "zh-CN": "前方 {count} 项",
    "zh-TW": "前方 {count} 項",
  },
  "computer.waited": entry("Waited {duration}", "已等待 {duration}", "已等待 {duration}"),

  "file.downloadFile": entry("Download file", "下载文件", "下載檔案"),
  "memory.delete": entry("Delete memory", "删除记忆", "刪除記憶"),

  "status.failed": entry("Incomplete", "未完成", "未完成"),
  "status.stopped": entry("Stopped", "已停止", "已停止"),
  "status.stopping": entry("Stopping", "正在停止", "正在停止"),
  "status.queued": entry("Queued", "排队中", "排隊中"),
  "status.awaitingPermission": entry("Awaiting permission", "等待授权", "等待授權"),
  "status.awaitingReply": entry("Awaiting reply", "等待回复", "等待回覆"),
  "status.processing": entry("Working", "正在处理", "正在處理"),
  "status.completed": entry("Completed", "已完成", "已完成"),

  "tool.verb.exec": entry("Running a command", "正在运行命令", "正在執行指令"),
  "tool.verb.generate_image": entry("Generating an image", "正在生成图片", "正在產生圖片"),
  "tool.verb.files_list": entry("Browsing files", "正在浏览目录", "正在瀏覽目錄"),
  "tool.verb.files_read": entry("Reading a file", "正在读取文件", "正在讀取檔案"),
  "tool.verb.files_write": entry("Writing a file", "正在写入文件", "正在寫入檔案"),
  "tool.verb.files_copy": entry("Copying a file", "正在复制文件", "正在複製檔案"),
  "tool.verb.publish_file": entry("Publishing a file", "正在发布文件", "正在發布檔案"),
  "tool.verb.web_search": entry("Searching the web", "正在搜索", "正在搜尋"),
  "tool.verb.web_fetch": entry("Reading a page", "正在读取网页", "正在讀取網頁"),
  "tool.verb.isolated_research": entry("Researching in isolation", "正在独立调研", "正在獨立研究"),
  "tool.verb.browser_goto": entry("Opening a page", "正在打开网页", "正在開啟網頁"),
  "tool.verb.browser_observe": entry("Looking at the page", "正在查看页面", "正在查看頁面"),
  "tool.verb.browser_snapshot": entry("Capturing the page", "正在抓取页面", "正在擷取頁面"),
  "tool.verb.browser_click": entry("Clicking an element", "正在点击元素", "正在點擊元素"),
  "tool.verb.browser_type": entry("Typing text", "正在输入文字", "正在輸入文字"),
  "tool.verb.browser_scroll": entry("Scrolling the page", "正在滚动页面", "正在捲動頁面"),
  "tool.verb.browser_screenshot": entry("Taking a screenshot", "正在截图", "正在截圖"),
  "tool.verb.browser_tabs": entry("Listing tabs", "正在列出标签页", "正在列出分頁"),
  "tool.verb.browser_select_tab": entry("Switching tabs", "正在切换标签页", "正在切換分頁"),
  "tool.verb.browser_upload": entry("Uploading a file", "正在上传文件", "正在上傳檔案"),
  "tool.verb.browser_download": entry("Downloading a file", "正在下载文件", "正在下載檔案"),
  "tool.verb.browser_status": entry("Checking the browser", "正在检查浏览器", "正在檢查瀏覽器"),
  "tool.verb.browser_resume": entry("Waiting for you to sign in", "等待你完成登录", "等待你完成登入"),
  "tool.verb.browser_action": entry("Operating the browser", "正在操作浏览器", "正在操作瀏覽器"),
  "tool.verb.computer_observe": entry("Looking at the desktop", "正在观察桌面", "正在觀察桌面"),
  "tool.verb.computer_screenshot": entry("Taking a screenshot", "正在截图", "正在截圖"),
  "tool.verb.computer_click": entry("Clicking", "正在点击", "正在點擊"),
  "tool.verb.computer_type": entry("Typing text", "正在输入文字", "正在輸入文字"),
  "tool.verb.computer_key": entry("Pressing keys", "正在按键", "正在按鍵"),
  "tool.verb.computer_scroll": entry("Scrolling", "正在滚动", "正在捲動"),
  "tool.verb.computer_move": entry("Moving the pointer", "正在移动指针", "正在移動游標"),
  "tool.verb.computer_drag": entry("Dragging", "正在拖动", "正在拖曳"),
  "tool.verb.computer_windows": entry("Listing windows", "正在列出窗口", "正在列出視窗"),
  "tool.verb.computer_apps": entry("Listing apps", "正在列出应用", "正在列出應用程式"),
  "tool.verb.computer_queue": entry("Waiting for the desktop", "正在排队等待桌面", "正在排隊等待桌面"),
  "tool.verb.computer_release": entry("Releasing the desktop", "正在归还桌面", "正在歸還桌面"),
  "tool.verb.request_computer_permission": entry("Waiting for your approval", "等待你的授权", "等待你的授權"),
  "tool.verb.request_user_input": entry("Waiting for your answer", "等待你的回答", "等待你的回答"),
  "tool.verb.memory_search": entry("Searching memory", "正在查询记忆", "正在查詢記憶"),
  "tool.verb.memory_save": entry("Saving to memory", "正在保存记忆", "正在儲存記憶"),
  "tool.verb.memory_delete": entry("Deleting a memory", "正在删除记忆", "正在刪除記憶"),
  "tool.verb.schedule_list": entry("Listing scheduled tasks", "正在查看定时任务", "正在查看排程工作"),
  "tool.verb.schedule_create": entry("Creating a scheduled task", "正在创建定时任务", "正在建立排程工作"),
  "tool.verb.schedule_update": entry("Updating a scheduled task", "正在更新定时任务", "正在更新排程工作"),
  "tool.verb.skills_list": entry("Listing skills", "正在查看技能", "正在查看技能"),
  "tool.verb.skills_read": entry("Reading a skill", "正在读取技能", "正在讀取技能"),
  "tool.verb.skills_promote": entry("Saving a skill", "正在保存技能", "正在儲存技能"),

  "tool.exec": entry("Run code", "运行代码", "執行程式碼"),
  "tool.image": entry("Generate image", "生成图片", "產生圖片"),
  "tool.filesList": entry("Browse files", "浏览文件", "瀏覽檔案"),
  "tool.filesRead": entry("Read file", "读取文件", "讀取檔案"),
  "tool.filesWrite": entry("Write file", "写入文件", "寫入檔案"),
  "tool.filesCopy": entry("Transfer file", "传输文件", "傳輸檔案"),
  "tool.publishFile": entry("Deliver file", "交付文件", "交付檔案"),
  "tool.search": entry("Search the web", "搜索资料", "搜尋資料"),
  "tool.fetch": entry("Read page", "读取网页", "讀取網頁"),
  "tool.isolatedResearch": entry("Isolated research", "独立调研", "獨立研究"),
  "tool.browserGoto": entry("Open page", "打开网页", "開啟網頁"),
  "tool.browserObserve": entry("Inspect page", "查看网页", "查看網頁"),
  "tool.browserSnapshot": entry("Capture page", "抓取页面", "擷取頁面"),
  "tool.browserClick": entry("Click page", "点击网页", "點擊網頁"),
  "tool.browserType": entry("Fill page", "填写网页", "填寫網頁"),
  "tool.browserScroll": entry("Browse page", "浏览网页", "瀏覽網頁"),
  "tool.browserScreenshot": entry("Capture page", "截取网页", "擷取網頁"),
  "tool.browserTabs": entry("View tabs", "查看标签页", "查看分頁"),
  "tool.browserSelectTab": entry("Switch tab", "切换标签页", "切換分頁"),
  "tool.browserUpload": entry("Upload file", "上传文件", "上傳檔案"),
  "tool.browserStatus": entry("View browser status", "查看浏览器状态", "查看瀏覽器狀態"),
  "tool.browserResume": entry("Resume browsing", "继续浏览", "繼續瀏覽"),
  "tool.browserAction": entry("Interact with page", "操作网页", "操作網頁"),
  "tool.computerObserve": entry("Inspect desktop", "查看桌面内容", "查看桌面內容"),
  "tool.computerScreenshot": entry("View computer", "查看电脑", "查看電腦"),
  "tool.computerClick": entry("Click computer", "点击电脑", "點擊電腦"),
  "tool.computerKey": entry("Use keyboard", "操作键盘", "操作鍵盤"),
  "tool.computerScroll": entry("Scroll computer", "滚动电脑", "捲動電腦畫面"),
  "tool.computerMove": entry("Move pointer", "移动指针", "移動指標"),
  "tool.computerDrag": entry("Drag on computer", "拖动电脑", "拖曳電腦畫面"),
  "tool.computerWindows": entry("Switch window", "切换窗口", "切換視窗"),
  "tool.computerApps": entry("Use application", "使用应用", "使用應用程式"),
  "tool.computerQueue": entry("Computer queue", "电脑排队", "電腦排隊"),
  "tool.computerRelease": entry("Release computer", "释放电脑", "釋放電腦"),
  "tool.computerPermission": entry("Request computer access", "请求使用电脑", "請求使用電腦"),
  "tool.memorySearch": entry("Find memories", "查找记忆", "尋找記憶"),
  "tool.memorySave": entry("Save memory", "保存记忆", "儲存記憶"),
  "tool.scheduleList": entry("View scheduled tasks", "查看定时任务", "查看排程工作"),
  "tool.scheduleCreate": entry("Create scheduled task", "创建定时任务", "建立排程工作"),
  "tool.scheduleUpdate": entry("Update scheduled task", "更新定时任务", "更新排程工作"),
  "tool.skillsList": entry("Find skills", "查找 Skills", "尋找 Skills"),
  "tool.skillsRead": entry("Read skill", "读取 Skill", "讀取 Skill"),
  "tool.skillsPromote": entry("Save skill", "保存技能", "儲存技能"),
  "tool.mcp": entry("MCP · {name}", "MCP · {name}", "MCP · {name}"),
  "tool.mcpRunning": entry("Calling MCP · {name}", "正在调用 MCP · {name}", "正在呼叫 MCP · {name}"),
  "tool.generic": entry("Tool call", "工具调用", "工具呼叫"),
  "tool.genericRunning": entry("Calling a tool", "正在调用工具", "正在呼叫工具"),

  "process.title": entry("Process", "处理过程", "處理過程"),
  "process.waitComputer": entry("Waiting for computer", "等待电脑", "等待電腦"),
  "process.waitProject": entry("Waiting for project workspace", "等待项目工作区", "等待專案工作區"),
  "process.thinking": entry("Thinking", "思考中", "思考中"),
  "process.thought": entry("Thought", "已思考", "已思考"),
  "process.thoughtFor": entry("Thought for {duration}", "已思考 {duration}", "已思考 {duration}"),
  "process.replying": entry("Responding", "正在回复", "正在回覆"),
  "process.writing": entry("Writing the reply", "正在撰写回复", "正在撰寫回覆"),
  "process.processed": entry("Processed", "已处理", "已處理"),
  "process.failedAfter": entry("Stopped by an error after {duration}", "处理 {duration} 后出错", "處理 {duration} 後出錯"),
  "process.stoppedAfter": entry("Stopped · processed {duration}", "已停止 · 处理了 {duration}", "已停止 · 處理了 {duration}"),
  "process.toolCalls": {
    en: { one: "{count} tool call", other: "{count} tool calls" },
    "zh-CN": "{count} 个工具调用",
    "zh-TW": "{count} 個工具呼叫",
  },
  "process.toolFailed": entry("{tool} failed", "{tool}失败", "{tool}失敗"),
  "process.group.running": entry("Using tools ({count})", "正在使用工具（{count}）", "正在使用工具（{count}）"),
  "process.group.done": {
    en: { one: "Used {count} tool", other: "Used {count} tools" },
    "zh-CN": "使用了 {count} 个工具",
    "zh-TW": "使用了 {count} 個工具",
  },
  "process.family.terminal": entry("Terminal", "终端", "終端機"),
  "process.family.files": entry("Files", "文件", "檔案"),
  "process.family.search": entry("Search", "搜索", "搜尋"),
  "process.family.browser": entry("Browser", "浏览器", "瀏覽器"),
  "process.family.computer": entry("Computer", "Computer", "Computer"),
  "process.family.image": entry("Images", "图片", "圖片"),
  "process.family.tool": entry("Tools", "工具", "工具"),
  "process.family.ask": entry("Needs you", "需要你", "需要你"),
  "process.fetchedWords": entry("{count} words", "{count} 字", "{count} 字"),

  "reasoning.providerDefault": entry("Provider default", "提供商默认", "提供者預設"),
  "reasoning.budgetValue": entry("Thinking budget · {count} tokens", "思考预算 · {count} tokens", "思考預算 · {count} tokens"),
  "reasoning.level.on": entry("On", "开启", "開啟"),
  "reasoning.level.off": entry("Off", "关闭", "關閉"),
  "reasoning.level.none": entry("None", "不思考", "不思考"),
  "reasoning.level.minimal": entry("Minimal", "极少", "極少"),
  "reasoning.level.low": entry("Low", "低", "低"),
  "reasoning.level.medium": entry("Medium", "中", "中"),
  "reasoning.level.high": entry("High", "高", "高"),
  "reasoning.level.xhigh": entry("Extra high", "极高", "極高"),
  "reasoning.level.max": entry("Maximum", "最高", "最高"),
} as const satisfies Messages;

export const processMessages = messages;
export type ProcessMessageKey = keyof typeof processMessages;
export type ProcessTranslator = (key: ProcessMessageKey, params?: MessageParams) => string;

export const processT: ProcessTranslator = createTranslator(processMessages);

export function formatProcessElapsed(milliseconds: number, translate: ProcessTranslator = processT): string {
  const seconds = Math.floor(Math.max(0, milliseconds) / 1000);
  if (seconds < 60) return translate("duration.seconds", { seconds });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return translate("duration.minutesSeconds", { minutes, seconds: seconds % 60 });
  return translate("duration.hoursMinutes", { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
}

export function computerQueueLabel(progress: ComputerQueueProgress, translate: ProcessTranslator = processT): string {
  return translate(`${progress.resource === "project" ? "workspace" : "computer"}.${progress.status}`);
}

export function computerQueueDetail(progress: ComputerQueueProgress, now?: number, translate: ProcessTranslator = processT): string {
  if (progress.status === "acquired") return "";
  return [
    translate("computer.ahead", { count: progress.waitingAhead }),
    translate("computer.waited", { duration: formatProcessElapsed(computerQueueWaitMilliseconds(progress, now), translate) }),
  ].join(" · ");
}
