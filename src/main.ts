import {
	Editor,
	MarkdownView,
	MarkdownFileInfo,
	Notice,
	Platform,
	Plugin,
	TAbstractFile,
	TFile,
	TFolder,
	WorkspaceLeaf,
	normalizePath,
} from "obsidian";
import {
	DEFAULT_SETTINGS,
	normalizeLinterSettings,
	normalizeSearchHistory,
	VaultChangelogSettingTab,
	VaultChangelogSettings,
} from "./settings";
import { LinterManager, type LintUndoRecord } from "./commands/linter";
import { setDefaultReadingPlanDays, setReadingStatus, getNoteWordCount } from "./reading-status";
import { applyExportBatch, type ExportBatchItem } from "./commands/export-batch-write";
import { DEFAULT_EXPORT_BATCH_FIELD, parseBatchList, type ParsedBatchEntry } from "./core/export-batch-field";
import {
	migrateBlockOpsFocusStyle,
	migrateBlockOpsMobileHandles,
	shouldInheritStampMarker,
	shouldMigrateChangeRulerSideToLeft,
	shouldMigrateDocDupHighlightToOn,
} from "./core/settings-migration";
import { normalizeRefactorRouting } from "./core/refactor-routing";
import {
	pushRefactorUndoRecord,
	type RefactorRecord,
} from "./core/refactor-transaction";
import { ChangelogStore } from "./store";
import { dateKey, monthKey } from "./utils/date";
import { detectGitAvailable, resolveBackendType } from "./backends/detect";
import { buildWeeklyDigestMd } from "./ui/smart";
import { detectBigEdits } from "./ui/classify";
import { DOC_DUP_MIN_FLOOR } from "./core/doc-dup";
import {
	buildQuoteText,
	extractMarkup,
	extractStrikethroughs,
	nearestHeading,
	removeMarkupAt,
	toggleStrikethroughText,
	toggleUnderlineText,
	underlineCharCount,
	type UnderlineItem,
} from "./core/underline";
import { StrikeDeleteModal } from "./ui/strike-delete-modal";
import { UNDERLINE_VIEW_TYPE } from "./views/underline-view";
import { underlineClickExtension } from "./ui/underline-click";
import { copyTextToClipboard, showUnderlineMenu } from "./ui/underline-menu";
import { TagCleanModal } from "./ui/tag-clean-modal";
import { SnapshotBackend } from "./backends/snapshot-backend";
import { SnapshotStore } from "./backends/snapshot-store";
import { GitBackend } from "./backends/git-backend";
import {
	ChangelogPanelView,
	PANEL_VIEW_TYPE,
} from "./views/changelog-panel-view";
import {
	ChangelogDashboardView,
	DASHBOARD_VIEW_TYPE,
} from "./views/changelog-dashboard-view";
import {
	ChangelogExplorerView,
	EXPLORER_VIEW_TYPE,
} from "./views/changelog-explorer-view";
import { BookshelfView, BOOKSHELF_VIEW_TYPE } from "./views/bookshelf-view";
import { HOME_VIEW_TYPE } from "./views/registry-constants";
import { ReadingProfileView, READING_PROFILE_VIEW_TYPE } from "./views/reading-profile-view";
import { CalendarView, CALENDAR_VIEW_TYPE } from "./views/calendar-view";
import { ReadingCalendarView, READING_CALENDAR_VIEW_TYPE } from "./views/reading-calendar-view";
import { INCOMPLETE_VIEW_TYPE } from "./views/incomplete-notes-view";
import { STAGING_VIEW_TYPE } from "./views/staging-view";
import { AI_SEARCH_VIEW_TYPE } from "./views/ai-search-view";
import { VaultCompletionSuggest } from "./ui/completion-suggest";
import { DEFAULT_EXPORT_DIR, resolveExportLogPath, type ExportRecord } from "./ui/export";
import { ExportHistoryStore } from "./core/export-history-store";
import { DomainStore } from "./core/domain-store";
import { ChangelogLogModal } from "./ui/changelog-log-modal";
import { NotePropertiesModal } from "./ui/note-properties-modal";
import { FileHistoryModal } from "./ui/file-history-modal";
import { VIEW_CATALOG } from "./views/catalog";
import { recordUsage, trackCommandSpec } from "./core/usage-log";
import { UsageLogModal } from "./ui/usage-log-modal";
import { TodayModal } from "./ui/today-modal";
import { diagnoseSwitcher, registerSidebarViewSwitcher } from "./ui/side-switcher";
import { buildDiagnosticsReport } from "./core/diagnostics";
import { DOC_DUP_VIEW_TYPE } from "./views/registry-constants";
import { EditorDiffManager, editorDiffExtension } from "./ui/editor-diff";
import { ChangeRulerManager, changeRulerExtension } from "./ui/change-ruler";
import { DocDupManager, docDupExtension } from "./ui/doc-dup-decor";
import { FragmentIndexManager } from "./ui/fragment-index";
import { fragmentBadgeExtension, notifyFragBadge } from "./ui/fragment-badge";
import { crossDocExtension, getCrossDoc } from "./ui/cross-doc";
import { EditorView } from "@codemirror/view";
import { TimeTravelManager, timeTravelExtension, DocTimeTravelModal, markerChipExtension, timeTravelRibbonExtension } from "./ui/time-travel";
import {
	blockRefInlineExtension,
	getBlockRefRuntime,
	loadBlockRefSnapshots,
	notifyBlockRefRedraw,
	refreshBlockRefFiles,
	registerBlockRefReading,
	scheduleBlockRefRefresh,
	warmBlockRefIndex,
} from "./ui/block-ref-inline";
import { anchorGuardExtension } from "./ui/anchor-guard";
// 块操作（Notion 式块手柄，v1 默认关）：手柄扩展 + 动作入口接线
import { blockHandleExtension } from "./ui/block-handle";
import {
	deselectBlockAt,
	handleActivated,
	handleDocChanged,
	handleRangeActivated,
	isTouchLike,
	openBlockEditAtCursor,
	openBlockMenuAtCursor,
	placeCursorInBlock,
} from "./ui/block-actions";
import { maybeShowBlockGuide } from "./ui/block-guide";
// 移动端「选段即弹」菜单（2026-10-16）：复用块动作条那一档贴底 UI，只在触摸设备生效
import { SelectionMenuHost } from "./ui/selection-menu";
import { logError, logWarn } from "./ui/error-log-panel";
import { ErrorLogManager, getDebug, type ErrorLogEntry } from "./core/log";
import { BulkPropsModal, openBulkPropsFor } from "./ui/bulk-props-modal";
import {
	BulkApplyRequest,
	BulkUndoRecord,
} from "./commands/bulk-props";
import type { OrganizeRecord } from "./commands/auto-organize";
import { planRenameRenumber, assignNumberingCascade, createNumberedChild, confirmCascadeSteps, createNumberedNoteAtCurrent } from "./commands/auto-organize";
import { promptNewNumbered } from "./ui/new-numbered-modal";
import { AutoOrganizeModal } from "./ui/auto-organize-modal";
import { FunctionMenuModal } from "./ui/function-menu-modal";
import { setHeaderGlobalMore } from "./ui/header-card";
import { openRandomNote } from "./commands/roam";
import type { BackendType, ChangeSource, FileChange } from "./models";
import { EventsStore } from "./events";
import { OutlineCaptureRuntime } from "./outline-capture-runtime";
import { CaptureHistoryStore } from "./core/outline-capture-history";
import { CaptureBaselineStore } from "./core/capture-baseline";
import { searchCacheSizeBytes } from "./core/search-cache-store";
import { swallow } from './core/swallow'
import { withFileWriteLock } from './core/fileLock'
import { ExportStagingStore } from "./ui/export-staging";
import { registerCommands } from "./commands/register";
import { createInCaptureBox } from "./capture-inbox";
import { registerCaptureRouting } from "./capture-route";
import { registerEmptyTabInboxButton } from "./ui/empty-tab-inbox-button";
import { registerViews } from "./views/registry";
import { REGISTERED_VIEW_TYPES } from "./views/registry";
import { ExplorerWordScanner } from "./core/explorer-wordcount";
import { ExplorerEnhance } from "./ui/file-explorer-enhance";
import { UsageTracker } from "./core/usage-tracker";
import { auditLog } from "./core/audit-log";
import { chronicle } from "./core/chronicle";
import { initReadingSessionService, getReadingSessionService } from "./core/reading-session";
import { getBackupStats, cleanBackups } from "./core/backup-cleaner";

/** 待查片段单条上限（超出截断）：避免把整篇笔记塞进清单与检索表达式。 */
const MAX_SAVED_PHRASE = 500;

export default class VaultChangelog extends Plugin {
	settings!: VaultChangelogSettings;

	/**
	 * 卡片工作台折叠集合的**唯一实例**：多个工作台面板共享同一份。
	 *
	 * 原来每个视图在 onOpen 时各抄一份 `settings.cwCollapsed`，各自写回 —— 两个面板
	 * 同时开着就是"后写的覆盖先写的"，A 里展开的分区在 B 里又变回折叠（2026-10-23）。
	 */
	private cwCollapsedSet: Set<string> | null = null;
	private collapsedSubs = new Set<() => void>();

	/** 取共享折叠集合（首次调用时从设置初始化；空数组是合法状态）。 */
	sharedCollapsedSet(): Set<string> {
		if (!this.cwCollapsedSet) {
			const saved = this.settings?.cwCollapsed;
			this.cwCollapsedSet = new Set(Array.isArray(saved) ? saved : ["links"]);
		}
		return this.cwCollapsedSet;
	}

	/** 订阅折叠变化（返回退订函数）。每个视图面板订阅一次，用来实时同步。 */
	onCollapsedChanged(cb: () => void): () => void {
		this.collapsedSubs.add(cb);
		return () => {
			this.collapsedSubs.delete(cb);
		};
	}

	/** 广播折叠变化：所有面板用**同一份数据**重画，不再各自覆盖。 */
	emitCollapsedChanged(): void {
		for (const cb of [...this.collapsedSubs]) {
			try {
				cb();
			} catch (e) {
			  /* 单个面板出错不该影响其它面板 */
			  swallow('main:silent', e)
			}
		}
	}
	store!: ChangelogStore;
	/** 合并 / 拆分 / 重组 事件存储（手动标记 + 后续自动疑似）。 */
	events!: EventsStore;
	/** 大纲条目自动收录（导入文件 / 粘贴文本 → 时间跨文档大纲条目）。 */
	outlineCapture!: OutlineCaptureRuntime;
	/** 增量导出暂存区（基线指纹持久化，与 events.json 同目录）。 */
	staging!: ExportStagingStore;
	/** 大纲领域词表（独立 json，唯一事实源；S1）。 */
	domains!: DomainStore;
	backendType: BackendType | null = null;
	changeSource: ChangeSource | null = null;
	/** 编辑器内联 diff 管理器（GitLens 式行标记），由设置页开关控制。 */
	editorDiff!: EditorDiffManager;
	/** 编辑器内「重复片段」高亮管理器（当前文档内部自相似），由设置页开关控制。 */
	docDup!: DocDupManager;
	/** 跨文档「片段级」重复索引（首次全量 + 之后 mtime 增量；只读，不改任何文件）。 */
	fragIndex!: FragmentIndexManager;
	changeRuler!: ChangeRulerManager;
	/** 原生文件浏览器增强：真字数扫描器（缓存落盘） + 装饰层。 */
	wordScanner!: ExplorerWordScanner;
	explorerEnhance?: ExplorerEnhance;
	/** 使用轨迹采集器（P0）：记录文件打开次数/时间，供文件树痕迹与"工作轨迹"使用。 */
	usage!: UsageTracker;
	/** 编辑器内智能自动补全（范围由设置勾选控制）。 */
	completionSuggest!: VaultCompletionSuggest;
	timeTravel!: TimeTravelManager;
	snapshot: SnapshotBackend | null = null;
	/** 非快照后端模式下按需构造的 fallback 快照存储（缓存到实例，避免每次调用都 new 一个、内存态不共享）。 */
	private fallbackStore: SnapshotStore | null = null;
	private git: GitBackend | null = null;
	/** enforceRetentionNow 的防抖定时器句柄，卸载时清理。 */
	private enforceRetentionTimer: ReturnType<typeof setTimeout> | null = null;
	private statusBarEl: HTMLElement | null = null;
	/** 上次打开插件的基准时间（ISO），用于面板「自打开以来」一键着陆（由 lastOpenAt 推导）。 */
	lastSessionAt: string = new Date(Date.now() - 7 * 86400000).toISOString();
	/** 最近一次批量属性/标签操作的撤销快照（供命令面板一键撤销）——始终指向撤销栈顶。 */
	lastBulkRecord: BulkUndoRecord | null = null;
	lastBulkReq: BulkApplyRequest | null = null;
	/**
	 * 批量操作**撤销栈**（最近 N 批，N = settings.bulkUndoDepth，默认 5）。
	 * 背景：原先只存一条记录、撤销后即清空 → 一次删多个标签时只能救回最后一批。
	 * 改为栈后**连按撤销**即可逐批往回退。
	 */
	bulkUndoStack: Array<{ record: BulkUndoRecord; req: BulkApplyRequest }> = [];

	/** 压入一条可撤销记录，裁剪到设置深度，并把栈顶同步给 lastBulkRecord / lastBulkReq。 */
	pushBulkUndo(record: BulkUndoRecord, req: BulkApplyRequest): void {
		const depth = this.bulkUndoDepth();
		this.bulkUndoStack.push({ record, req });
		while (this.bulkUndoStack.length > depth) this.bulkUndoStack.shift();
		this.syncBulkTop();
	}

	/** 弹出栈顶待撤销记录（只出栈，不还原）。 */
	popBulkUndo(): { record: BulkUndoRecord; req: BulkApplyRequest } | null {
		const top = this.bulkUndoStack.pop() ?? null;
		this.syncBulkTop();
		return top;
	}

	/** 设置里的撤销栈深度（1–10，非法值回退 5）。 */
	bulkUndoDepth(): number {
		const n = Number(this.settings?.bulkUndoDepth);
		if (!Number.isFinite(n)) return 5;
		return Math.max(1, Math.min(10, Math.round(n)));
	}

	private syncBulkTop(): void {
		const top = this.bulkUndoStack[this.bulkUndoStack.length - 1];
		this.lastBulkRecord = top ? top.record : null;
		this.lastBulkReq = top ? top.req : null;
	}

	/**
	 * 摘录自动分流的撤销栈（最近 N 批，N = `settings.refactorRouting.undoDepth`，默认 3）。
	 * 与 bulkUndoStack 同语义：连按「撤销上次摘录分流」逐批往回退。
	 * ⚠️ 只存内存 —— 快照是文件全文，落盘会污染 data.json。
	 */
	refactorUndoStack: RefactorRecord[] = [];

	/** 压入一条分流可撤销记录，并按设置深度裁剪（丢最旧）。 */
	pushRefactorUndo(record: RefactorRecord): void {
		const depth = Number(this.settings?.refactorRouting?.undoDepth ?? 3);
		this.refactorUndoStack = pushRefactorUndoRecord(this.refactorUndoStack, record, depth);
	}
	/** 最近一次「自动分类/编号」整理的可撤销记录（供整理台与命令面板一键撤销）。 */
	lastOrganizeRecord: OrganizeRecord | null = null;
	/**
	 * 整理台 / 单文件分配命令 / 撤销在执行自身改名时，临时置 true 以屏蔽「手动移动自动重算编号」钩子，
	 * 避免我们自己的批量改名再次触发重算、形成回环或重复改名。
	 */
	suppressRenameRenumber = false;
	/** 设置页实例引用，供视图「设置」按钮直接跳转到对应分区。 */
	settingTab: VaultChangelogSettingTab | null = null;
	/** 导出记录独立持久化存储（原子写，只增不减，避免丢记录）。 */
	exportHistory!: ExportHistoryStore;
	/** 轻量排版整理（Linter）调度器：保存后自动整理 + 防回环。 */
	linter!: LinterManager;
	/** 上一次排版整理的整篇原文快照（规则会改正文，故撤销必须存整篇而不是只存属性）。 */
	lastLintUndo: LintUndoRecord | null = null;

	/** 启动落点：延迟一会儿等布局稳定，避免和恢复布局打架；只在新标签开，不动用户现有标签。 */
	private openHomeOnStartup(): void {
		window.setTimeout(() => {
			try {
				const ws = this.app.workspace;
				if (ws.getLeavesOfType(HOME_VIEW_TYPE).length > 0) return;
				const leaf = ws.getLeaf("tab");
				void leaf.setViewState({ type: HOME_VIEW_TYPE, active: true });
			} catch (e) {
				swallow("main:open-home-on-startup", e);
			}
		}, 900);
	}

	async onload(): Promise<void> {
		// R1-c3：所有视图头部卡的 ⋯ 共用的模态页入口（一次注册，不用 10 个视图各写一份）。
		setHeaderGlobalMore([
			{
				label: "🪟 模态页面（全部）",
				icon: "layout-grid",
				onClick: () => new FunctionMenuModal(this, "模态页面").open(),
			},
		]);
		await this.loadSettings();
		// 原生文件浏览器增强：真字数扫描器（缓存落盘，重启只读盘）
		this.wordScanner = new ExplorerWordScanner(this.app);
		void this.wordScanner.loadCache();
		// 使用轨迹采集：记录文件打开次数/时间（纯本地，落盘 .repo-dashboard/usage.json）。
		// 只做"记录"，不接管任何原生排序；痕迹显示与"工作轨迹"是后续阶段。
		this.usage = new UsageTracker(this.app);
		await this.usage.load();
		this.usage.setEnabled(this.settings.usageTrack !== false);
		this.registerEvent(
			this.app.workspace.on("file-open", (file) => {
				if (file && file.extension === "md") this.usage.record(file.path);
			}),
		);
		this.registerEvent(
			this.app.vault.on("rename", (f, oldPath) => {
				if (f.path.endsWith(".md")) this.usage.rename(oldPath, f.path);
			}),
		);
		this.registerEvent(
			this.app.vault.on("delete", (f) => {
				if (f.path.endsWith(".md")) this.usage.remove(f.path);
			}),
		);
		// 导出记录独立持久化存储（原子写，只增不减）
		this.exportHistory = new ExportHistoryStore(this);
		await this.exportHistory.load();
		// 排版整理调度器（默认总开关关闭，装了不会立刻改文件）
		this.linter = new LinterManager(this);
		// 应用外观设置：衬线标题开关（在 obsidian 加载前就挂好，避免首次渲染闪无衬线）
		document.body.classList.toggle(
			"vc-serif-headings",
			!!this.settings.useSerifHeadings,
		);
		// 「自打开以来」基准：取上次打开时间，再把 lastOpenAt 刷新为现在（供下次打开）。
		this.lastSessionAt =
			this.settings.lastOpenAt ??
			new Date(Date.now() - 7 * 86400000).toISOString();
		this.settings.lastOpenAt = new Date().toISOString();
		await this.saveSettings();

		// 错误日志持久化（2026-10-16）：落盘到插件目录的 error-log.json，**重启不再清空**。
		// 必须放在 registerGlobalErrorCapture 之前：否则启动早期的报错只进内存、下次才落盘。
		this.setupErrorLogPersistence();

		// 全局错误捕获 → 写入错误日志面板（不阻塞原有逻辑，仅旁路记录）
		this.registerGlobalErrorCapture();
		// 大纲领域词表：独立 .repo-dashboard/domains.json，与 data.json 隔离（S1）
		this.domains = new DomainStore(this.app.vault.adapter, this.settings.storageDir);
		await this.domains.load();
		this.store = new ChangelogStore();
		this.events = new EventsStore(
			this.app.vault.adapter,
			this.settings.storageDir,
			this.settings.maxEvents,
		);
		// 大纲条目自动收录：导入文件（create 聚合防抖）与粘贴文本（editor-paste）
		// 两条路径，最终都走预览确认写入 events.json（见 outline-capture-runtime.ts）
		this.outlineCapture = new OutlineCaptureRuntime(
			this.app,
			this.events,
			// 处理历史（同意/拒绝都留痕）：只写 outline-capture-history.json，绝不碰大纲条目
			new CaptureHistoryStore(this.app.vault.adapter, this.settings.storageDir),
			() => this.settings,
			// 文件基线：第一次见到的旧文件只登记、不产生条目 —— 挡「整库拷贝把全库标题灌成今日」
			new CaptureBaselineStore(this.app.vault.adapter, this.settings.storageDir),
		);
		// 增量导出暂存区：与 events.json 同目录，基线指纹跨重启保留
		this.staging = new ExportStagingStore(
			this.app.vault.adapter,
			this.settings.storageDir,
			() => this.resolveLastExportTime(),
		);

		await this.reconcileBackend();
		// 写操作审计中枢：storageDir 此时已确定，初始化单例（异步加载历史，不阻塞）
		auditLog.init(this.app.vault.adapter, this.settings.storageDir);
		// 编年史 ledger（时光回廊数据地基）：与审计同根但独立成档，按月分片、只追加不裁剪。
		// 过滤口径对齐快照后端，避免账本里混入附件与插件自身数据。
		chronicle.init(this.app.vault.adapter, this.settings.storageDir);
		chronicle.configure({
			enabled: this.settings.chronicleEnabled,
			trackExtensions: this.settings.trackExtensions,
			ignoreFolders: this.settings.ignoreFolders,
		});
		// 阅读会话采集（阅读详情「阶段二」）：独立存储于 .repo-dashboard/reading-sessions/，
		// 不写 frontmatter（避免全库 mtime 变动 → 重建索引）；失焦/模态/空闲封顶。
		initReadingSessionService(this.app, this.app.vault.adapter, this.settings.storageDir);
		this.reconfigureReadingSession();
		getReadingSessionService()?.start();
		// 同步导出记录：移除归档文件已被手动删除的过时条目
		void this.syncExportRecords();
		this.registerVaultEvents();

		// 注册全部自定义视图（类型与工厂集中在 views/registry.ts）
		registerViews(this);

		this.addRibbonIcon("git-pull-request", "仓库仪表盘", () => {
			// 移动端无独立侧栏主视图，点击直接打开看板主视图（更易找到）；
			// 桌面端打开右侧栏面板，与原有习惯一致。
			if (Platform.isMobile) {
				void this.activateView(DASHBOARD_VIEW_TYPE).catch(() => {});
			} else {
				void this.activateView(PANEL_VIEW_TYPE, "right").catch(() => {});
			}
		});
		// 其余视图（阅读画像 / 变动日历 / 读书日历 / 未完成笔记 / 增量导出·暂存区）不再占 ribbon，
		// 统一由「功能菜单 / 引导」按位置分组打开；对应命令仍保留在命令面板供键盘调用。
		this.addRibbonIcon("scroll-text", "变动日志", () => {
			if (!this.changeSource) {
				new Notice("后端未就绪");
				return;
			}
			void this.openChangelogLog();
		});

		// 中心功能菜单 / 引导：随时查看全部视图与模态，方便快速切换与复习功能。
		this.addRibbonIcon("layout-grid", "仓库与书架：功能菜单", () => {
			new FunctionMenuModal(this).open();
		});

		// 随机漫游笔记：点一下**直接随机打开一篇**（与 Obsidian「随机打开笔记」一致）；
		// 漫游范围在「设置 → 书架与阅读 → 🎲 随机漫游笔记」里配置。
		this.addRibbonIcon("shuffle", "随机漫游笔记：打开一篇随机笔记", () => {
			openRandomNote(this, this.settings.roam);
		});

		// 捕获箱：一键新建今日文档（收件箱/<YYYY>/<YYMMDD>[-标题].md）并在新标签打开。
		// 新建是每日最高频动作，故破例占用 ribbon；箱内文件在这里落地后再统一分流。
		this.addRibbonIcon("inbox", "新建收件箱文档", () => {
			void createInCaptureBox(this);
		});

		// 原生空白标签页：额外注入一个「新建收件箱笔记」按钮（不改动原生「新建笔记」）。
		// 与原 ribbon / 命令复用同一 createInCaptureBox；可在设置里关闭。
		registerEmptyTabInboxButton(this);

		// 视图切换器：位置无关地给本插件视图加「☰ 视图」入口。
		registerSidebarViewSwitcher(this);
		this.addCommand({
			id: "diagnose-view-switcher",
			name: "更好的仓库：诊断视图切换入口（自动复制文本）",
			callback: async () => {
				const text = diagnoseSwitcher(this);
				try {
					await navigator.clipboard.writeText(text);
					await this.app.vault.adapter.write(".obsidian/switcher-diagnostic-vault.txt", text);
					new Notice(`诊断已复制+写入文件：\n${text}`, 15000);
				} catch {
					new Notice(text, 15000);
				}
			},
		});

		// 报障：一键复制诊断包（环境 / 规模 / 脱敏设置 / 最近错误），用户直接粘给作者即可
		this.addCommand({
			id: "copy-diagnostics-bundle",
			name: "更好的仓库：复制诊断包（报障用）",
			callback: async () => {
				await this.copyDiagnosticsBundle();
			},
		});

		// 移动端：还原桌面布局时可能把侧栏视图错放到主区域，加载完成后清理一次。
		// 桌面端：历史版本 split:true 造成的侧栏垂直分割（explorer 只显半屏）也在此清理还原。
		this.app.workspace.onLayoutReady(() => {
			this.reconcileMobileSidebarViews();
			this.reconcileDesktopSidebarSplit();
			// 视图 side 改过（如收件箱由侧栏改 TAB）后，清掉旧布局残留在侧栏的 leaf
			this.migrateMainViewsOutOfSidebar();
			// 原生文件浏览器增强：布局就绪后再启用（此时文件已全加载，统计才完整）
			if (this.settings.explorerEnhance) this.enableExplorerEnhance();
			// 首页落点（D3，2026-12-05 拍板）：默认关；开启时新标签打开首页，已有则不重复。
			if (this.settings.homeOpenOnStartup) this.openHomeOnStartup();
		});

		// 优质交互细节：移动端点击交互元素触发轻量触觉反馈（仅支持 vibrate 的设备，
		// 桌面/不支持时静默无副作用）。集中事件委托，零侵入、不逐个改按钮。
		if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
			const VC_HAPTIC_SEL = ".vc-nav,.vc-cmd-btn,.vc-tool-btn,.vc-toggle-btn,.vc-card-action-btn,.vc-inbox-act,.vc-tf-hist,.vc-report-btn";
			this.registerDomEvent(document, "click", (ev: Event) => {
				const t = ev.target as HTMLElement | null;
				if (t && t.closest(VC_HAPTIC_SEL)) navigator.vibrate?.(8);
			});
		}

		// 使用频次埋点：只在此处包一层 addCommand，不改 106 处调用点。
		// 只记入口 id + 时间，且不进设置页（跨插件一致性约定 §一）。
		const origAddCommand = this.addCommand.bind(this);
		(this as any).addCommand = (spec: any) =>
			origAddCommand(trackCommandSpec(this, spec));

		// 注册全部命令面板命令（按域分组集中在 commands/register.ts）
		registerCommands(this);

		// 使用频次：无设置分区，只读面板由命令打开（跨插件一致性约定 §一）
		this.addCommand({
			id: "view-usage-frequency",
			name: "更好的仓库：查看使用频次",
			callback: () => new UsageLogModal(this.app, this).open(),
		});

		// 「今天」总入口（2026-11-18）：三插件能力的意义层，全局可唤起，建议绑快捷键。
		this.addCommand({
			id: "open-today-panel",
			name: "更好的仓库：今天（此刻该干什么）",
			callback: () => new TodayModal(this.app, this).open(),
		});

		const settingTab = new VaultChangelogSettingTab(this.app, this);
		this.settingTab = settingTab;
		this.addSettingTab(settingTab);

		// 编辑器内联 diff 装饰（GitLens 式）：标记自上次记录版本以来新增 / 修改的行。
		// 纯本地变动追踪，与「真正的 git」同步无关。
		this.editorDiff = new EditorDiffManager(this);
		this.registerEditorExtension(editorDiffExtension);

		// 编辑器内「重复片段」高亮：把**当前文档内部**重复出现的片段用区间底色标出（纯只读装饰，不改正文）。
		// 与上面的行装饰刻意区分：行装饰的基准是「上一版基线」，这里是「文档自身」。
		this.docDup = new DocDupManager(this);
		this.registerEditorExtension(docDupExtension(this));
		// 跨文档片段重复：索引**按需**建（打开「重复片段」清单时才全量扫一次，之后增量），
		// 这里只挂角标扩展 —— 索引未就绪时角标自然为空，不会有后台常驻任务。
		this.fragIndex = new FragmentIndexManager(this);
		this.registerEditorExtension(fragmentBadgeExtension(this));
		// 跨文档重复：把「用户手动标记的基准」在全库里的同文位置用**灰蓝虚线**标出。
		// 纯装饰、不主动扫描 —— 没有任何后台全库任务（用户 2026-10-06 的前提）。
		this.registerEditorExtension(crossDocExtension(this));
		// 状态栏：本文重复组数（只在有重复时显示，点击跳「本文重复」视图；移动端无状态栏 → 内部跳过）
		this.docDup.attachStatusBar(() => {
			void this.activateView(DOC_DUP_VIEW_TYPE, "right").catch(() => {});
		});

		// 编辑器右侧「变更总览条」：按整篇高度比例标出新增 / 修改行（纯覆盖层，不改文档）。
		this.changeRuler = new ChangeRulerManager(this);
		this.registerEditorExtension(changeRulerExtension(this.changeRuler));

		// 文档内时间旅行：按行回溯内容引入时间，支持内联高亮 + 回溯只读视图。
		this.timeTravel = new TimeTravelManager(this);
		this.registerEditorExtension(timeTravelExtension);
		// 文档内时间旅行「时间轴 ribbon」：高亮激活时在编辑器边缘画引入日期色带
		this.registerEditorExtension(timeTravelRibbonExtension(this));
		this.registerEditorExtension(markerChipExtension(this));

		// 行内块引用：把正文里的 [[文件#^锚点]] / ![[文件#^锚点]] 铺开成引用块正文
		this.registerEditorExtension(blockRefInlineExtension(this));
		// 阅读模式同样铺开（阅读视图 / 悬停预览 / 整页嵌入内部），否则带 ! 的会被
		// Obsidian 渲染成块级卡片，破坏段落 —— 这是"更好的嵌入"的主战场
		registerBlockRefReading(this);
		// 锚点保护：回车 / 退格 / 删除 不把段尾的 `^id` 弄丢（抄 a-outline；锚点一丢引用全失效）
		this.registerEditorExtension(anchorGuardExtension());

		// 文档内点击划线：编辑模式下点击 <u> 区间 → 弹出动作条（复制 / 移除划线 / 引用），
		// 并**不移动光标**（mousedown 里 preventDefault，否则 Live Preview 会把 <u> 摊成源码）
		this.registerEditorExtension(underlineClickExtension(this));

		// 块操作（Notion 式块手柄）→ 动作条 → 十来个动作。
		// **默认关**（settings.blockOpsEnabled）—— 不开则这个扩展什么都不做，与以前完全一样。
		// 「用哪种形态」：桌面看设置（行首小按钮 / 左侧独立带）；**移动端恒为行首内联手柄**
		// （2026-10-20：不再单占左侧一列 —— 手柄画进段落行首，有首行缩进时借缩进的位置，正文零位移）。
		const blockOpsUseBand = (): boolean =>
			!isTouchLike() && this.settings.blockOpsDesktopStyle === "gutter";
		this.registerEditorExtension(
			blockHandleExtension({
				isEnabled: () => this.settings.blockOpsEnabled === true,
				useBand: blockOpsUseBand,
				isTouch: () => isTouchLike(),
				mobileHandles: () => this.settings.blockOpsMobileHandles ?? "all",
				// 触发时机：抬手才开（默认，防滚动误触）/ 按下即开（旧行为）
				handleTrigger: () => this.settings.blockOpsHandleTrigger ?? "release",
				// 轻点行为：开条（默认）/ 淡档只落光标（把"轻点"还给正文）
				handleTapMode: () => this.settings.blockOpsHandleTap ?? "open",
				// 淡档轻点 = 落光标：既不弹菜单，也顺手把这块切成当前块（实心）
				onCursor: (t) => {
					const ed = this.app.workspace.getActiveViewOfType(MarkdownView)?.editor;
					if (ed) placeCursorInBlock(ed, t);
				},
				onActivate: (t) => {
					const ed = this.app.workspace.getActiveViewOfType(MarkdownView)?.editor;
					if (ed) handleActivated(this, ed, t);
				},
				// 连选区间（桌面 shift+点手柄 / 移动端长按手柄）：从起点连选到这一块
				onRange: (t) => {
					const ed = this.app.workspace.getActiveViewOfType(MarkdownView)?.editor;
					if (ed) handleRangeActivated(this, ed, t);
				},
				// 正文一改：多选选中集的行号就漂了 → 清空（CM6 侧的标记自己会清，这边清插件层那份）
				onDocChanged: () => handleDocChanged(this),
				// 已选块行首的勾选框被点 → 把这一块移出选中集（多选唯一的逐个取消入口）
				onUncheck: (line) => {
					const ed = this.app.workspace.getActiveViewOfType(MarkdownView)?.editor;
					if (ed) deselectBlockAt(this, ed, line);
				},
			}),
		);

		// 移动端「选段即弹」菜单：手机上选一段文字 → 贴底弹一条（复制 / 下划线 /
		// 创建高亮块 / 基准片段 / 搜索 + 「⋯ 更多」）。与块操作相互独立（块操作总开关关着
		// 也照常可用，只有「⋯ 更多」里的「块操作…」会置灰并说明原因）。
		// 默认开，可在设置 → 🧩 块操作里关掉；**只在触摸设备生效**（桌面有右键菜单）。
		const selectionMenu = new SelectionMenuHost(this);
		this.registerEditorExtension(selectionMenu.createExtension());

		// 块操作首次引导：进编辑器时提示一次（看过就记标志，绝不刷屏）。
		// active-leaf-change 触发很频繁，但标志已写时这里第一行就返回，代价可忽略。
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", () => {
				if (!this.app.workspace.getActiveViewOfType(MarkdownView)) return;
				maybeShowBlockGuide(this);
			}),
		);

		// 阅读模式（preview）点击标记：划线是真实 <u>、删除线是 <del>/<s>（平台渲染不同元素），
		// 都是稳定真实 DOM → 用全局 click 监听处理，弹出同一套动作条。
		// 编辑模式由上面 CM6 扩展接管，这里用 getMode()!=="preview" 过滤，避免重复触发。
		this.registerDomEvent(document, "click", (e: MouseEvent) => {
			const u = (e.target as HTMLElement | null)?.closest("u, del, s");
			if (!u) return;
			const md = this.app.workspace.getActiveViewOfType(MarkdownView);
			if (!md || md.getMode() !== "preview") return;
			// 只认「当前这篇预览里」的标记元素：别处（侧栏 / 其它面板）也有 <u>/<del>，
			// 不该因为这些元素弹出动作条
			if (!md.contentEl.contains(u)) return;
			// 正在拖选文字：不弹（否则每次选完都蹦出一个条）
			const sel = window.getSelection();
			if (sel && !sel.isCollapsed) return;
			const text = (u.textContent ?? "").trim();
			if (!text) return;
			const file = md.file;
			const rect = u.getBoundingClientRect();
			// 阅读模式拿不到字符下标，只能按元素位置弹出、按「文字」反查源码里的那处标记
			const show = (content: string): void => {
				// 按文字反查（阅读模式拿不到字符下标）；划线 / 删除线都在 extractMarkup 里
				const item = file ? extractMarkup(content).find((x) => x.text === text) : undefined;
				this.openUnderlineMenu({
					x: rect.left + rect.width / 2,
					y: rect.bottom,
					item: item ?? { text, kind: "u", from: 0, to: 0, line: 0 },
					heading: item ? nearestHeading(content, item.line) : undefined,
					remove: async () => {
						if (!file || !item) {
							new Notice("这处标记找不到对应的源码位置，请重新点一次");
							return;
						}
						let removed = false;
						// 用 vault.process 拿到**最新**内容再改；下标对不上就原样返回（宁可不动，不可改错）
						// 写锁：移除划线改的是用户正文，与编辑器保存/其它修复入口并发时会互相覆盖
						await withFileWriteLock(file.path, () =>
							this.app.vault.process(file, (c) => {
								const next = removeMarkupAt(c, item);
								if (next === null) return c;
								removed = true;
								return next;
							})
						);
						new Notice(removed ? "已移除这处划线" : "这处划线已经变了，请重新点一次");
					},
				});
			};
			if (file) {
				void this.app.vault.cachedRead(file).then(show);
			} else {
				show("");
			}
		});

		// 块引用索引预热：全库扫一遍高亮块，供 @ 补全出候选。
		// 放在布局就绪之后，不阻塞启动；按 mtime 缓存，源文件改动才重建。
		// 同时载入「失链兜底快照」（基准被删后引用仍显示上次已知内容）。
		this.app.workspace.onLayoutReady(() => {
			void loadBlockRefSnapshots(this).then(() => warmBlockRefIndex(this, this.app));
		});

		// 智能自动补全（IDE 式）：范围由设置勾选，未勾选的 provider 不执行 → 零开销。
		// 说明：这里总是注册，是否在具体位置弹出由 onTrigger 依据设置判定
		// （Obsidian 没有反注册 EditorSuggest 的 API，靠内部开关比反复注册更稳）。
		this.completionSuggest = new VaultCompletionSuggest(this.app, this);
		this.registerEditorSuggest(this.completionSuggest);
		this.registerEvent(
			this.app.workspace.on("editor-change", (editor: Editor, info: any) => {
				const file = info?.file as TFile | null;
				const view = (editor as unknown as { cm: any }).cm;
				if (file && view) {
					this.editorDiff.schedule(file.path, view);
					this.changeRuler.schedule(view);
					this.docDup.schedule(file.path, view);
				}
				// 补全的文档候选以 mtime 为缓存键，mtime 要等保存才变 → 这里先标脏
				if (file) this.completionSuggest?.markDirty(file.path);
				// 排版整理：「退出笔记时整理」模式标脏（编辑过的笔记离开时才整理）
				if (file) this.linter?.onEditorChange(file);
			}),
		);
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", () => {
				this.editorDiff.scheduleActive();
				this.changeRuler.scheduleActive();
				this.docDup.scheduleActive();
				// 排版整理：「退出笔记时整理」模式在离开被编辑过的笔记时触发
				this.linter?.onActiveLeafChange();
			}),
		);

		// 文件管理器 / 编辑器右键菜单：快速打开版本历史
		this.registerEvent(
			this.app.workspace.on("file-menu", (menu, file: TAbstractFile) => {
				// 收集文件管理器当前选中的文件（支持多选批量）。
				// 若右键项本身也在选中集合内，则合并所有选中文件；否则仅用右键项。
				const selectedFiles = this.collectFileExplorerSelection();
				const targets: TAbstractFile[] = selectedFiles.length
					? selectedFiles
					: [file];
				// 文件夹右键也算「有可批量对象」：openBulkPropsFor 会把文件夹递归展开为其下的 .md。
				// 否则右键单个文件夹时 targets=[folder]、hasMarkdown=false，批量属性/标签菜单被隐藏。
				const hasMarkdown = targets.some(
					(t) => t instanceof TFolder || (t instanceof TFile && t.extension === "md"),
				);

				if (file instanceof TFile && this.changeSource) {
					if (this.settings.trackExtensions.includes(file.extension.toLowerCase())) {
						menu.addItem((item) =>
							item
								.setTitle("仓库仪表盘：查看版本历史")
								.setIcon("history")
								.onClick(() => {
									new FileHistoryModal(
										this.app,
										this.changeSource!,
										file.path,
										this.store,
									).open();
								}),
						);
					}
					// 编辑笔记属性（阅读状态/评分/进度）——插件维护字段
					menu.addItem((item) =>
						item
							.setTitle("编辑笔记属性")
							.setIcon("pencil-glyph")
							.onClick(() => {
								new NotePropertiesModal(this.app, file).open();
							}),
					);
				}

				// 一键标记阅读状态：调用统一入口（自动维护 开始日期/已读日期/进度/打卡），
				// 保护历史（重标已读不覆盖原始已读日期）。支持文件管理器多选批量。
				const mdTargets = targets.filter(
					(t): t is TFile => t instanceof TFile && t.extension === "md",
				);
				if (mdTargets.length) {
					const mark = async (status: "在读" | "已读") => {
						let changed = 0;
						let failed = 0;
						for (const f of mdTargets) {
							// 单篇失败（文件被占用/同步工具改动）不中断整批，汇总到结尾提示
							try {
								await setReadingStatus(this.app, f, status, { notifyOnFail: false });
								changed++;
							} catch {
								failed++;
							}
						}
						new Notice(
							failed
								? `已标记 ${changed} 篇为「${status}」，${failed} 篇写入失败（文件被占用/同步工具改动）`
								: `已标记 ${changed} 篇为「${status}」`,
						);
						this.bookshelfRefresh?.();
					};
					const suffix = mdTargets.length > 1 ? `（${mdTargets.length} 篇）` : "";
					menu.addItem((item) =>
						item
							.setTitle("标记为在读" + suffix)
							.setIcon("book-open")
							.onClick(() => void mark("在读")),
					);
					menu.addItem((item) =>
						item
							.setTitle("标记为已读" + suffix)
							.setIcon("check-check")
							.onClick(() => void mark("已读")),
					);
				}

				// 批量属性/标签：文件夹右键、或（选中）markdown 文件右键；支持添加与删除两种模式
				const canBulk =
					file instanceof TFolder ||
					(file instanceof TFile && file.extension === "md");
				if (canBulk && hasMarkdown) {
					menu.addItem((item) =>
						item
							.setTitle("更好的仓库：批量添加属性/标签…")
							.setIcon("tags")
							.onClick(() => {
								openBulkPropsFor(this, targets as (TFolder | TFile)[]);
							}),
					);
					menu.addItem((item) =>
						item
							.setTitle("更好的仓库：批量删除属性/标签…")
							.setIcon("tags")
							.onClick(() => {
								openBulkPropsFor(this, targets as (TFolder | TFile)[], "delete");
							}),
					);
				}

				// 整理台：限定当前文件夹（或文件所在文件夹）范围
				const scopeFolder =
					file instanceof TFolder ? file : file instanceof TFile ? file.parent : null;
				if (scopeFolder) {
					menu.addItem((item) =>
						item
							.setTitle("更好的仓库：在此自动分类 / 重编号…")
							.setIcon("folder-tree")
							.onClick(() => {
								new AutoOrganizeModal(this, scopeFolder.path).open();
							}),
					);
				}

				// 编号：分配编号（级联补齐父目录）—— 文件 / 文件夹均可用
				menu.addItem((item) =>
					item
						.setTitle("更好的仓库：分配编号（级联补齐父目录）")
						.setIcon("list-ordered")
						.onClick(async () => {
							const cfg = this.settings.autoOrganize?.numbering;
							if (!cfg || cfg.roots.length === 0) {
								new Notice("尚未配置编号根，请先在「设置 → 整理与编号」里添加。");
								return;
							}
							const res = await assignNumberingCascade(this, file.path, cfg, (s) =>
								confirmCascadeSteps(this, s),
							);
							if (!res.ok) {
								new Notice(res.reason ?? "已取消。");
								return;
							}
							new Notice(`已分配编号：${res.path}`);
						}),
				);

				// 新建编号笔记 / 文件夹：文件夹右键、或 .md 文件右键（以所在目录为父目录）
				const nfParent =
					file instanceof TFolder
						? file
						: file instanceof TFile && file.extension === "md"
							? file.parent
							: null;
				if (nfParent) {
					menu.addItem((item) =>
						item
							.setTitle("更好的仓库：在此新建编号笔记")
							.setIcon("file-plus")
							.onClick(async () => {
								const cfg = this.settings.autoOrganize?.numbering;
								if (!cfg || cfg.roots.length === 0) {
									new Notice("尚未配置编号根，请先在「设置 → 整理与编号」里添加。");
									return;
								}
								const title = await promptNewNumbered(this.app, {
									title: "新建编号笔记",
									placeholder: "输入标题（不要填编号）",
								});
								if (title === null) return;
								const res = await createNumberedChild(
									this,
									nfParent.path,
									cfg,
									true,
									title,
									(s) => confirmCascadeSteps(this, s),
								);
								if (!res.ok) {
									new Notice(res.reason ?? "已取消。");
									return;
								}
								new Notice(`已新建编号笔记：${res.path}`);
							}),
					);
					menu.addItem((item) =>
						item
							.setTitle("更好的仓库：在此新建编号文件夹")
							.setIcon("folder-plus")
							.onClick(async () => {
								const cfg = this.settings.autoOrganize?.numbering;
								if (!cfg || cfg.roots.length === 0) {
									new Notice("尚未配置编号根，请先在「设置 → 整理与编号」里添加。");
									return;
								}
								const title = await promptNewNumbered(this.app, {
									title: "新建编号文件夹",
									placeholder: "输入标题（不要填编号）",
								});
								if (title === null) return;
								const res = await createNumberedChild(
									this,
									nfParent.path,
									cfg,
									false,
									title,
									(s) => confirmCascadeSteps(this, s),
								);
								if (!res.ok) {
									new Notice(res.reason ?? "已取消。");
									return;
								}
								new Notice(`已新建编号文件夹：${res.path}`);
							}),
					);
				}
				}),
				);
				this.registerEvent(
					this.app.workspace.on(
						"editor-menu",
						(menu, editor: Editor, view: any) => {
							const file = view?.file;
							if (!file || !this.changeSource) return;
							menu.addItem((item) =>
								item
									.setTitle("仓库仪表盘：查看版本历史")
							.setIcon("history")
							.onClick(() => {
								new FileHistoryModal(
									this.app,
									this.changeSource!,
									file.path,
									this.store,
								).open();
							}),
					);
							// 选中一段文本 → 存入高级搜索「待查片段」，之后可一键找出它在库里出现的所有位置
							const sel = editor?.getSelection?.() ?? "";
							if (sel && sel.trim()) {
								// 文档划线：给选中内容加 / 去 <u>…</u>（toggle，防重复嵌套）
								// 定位：仅「当前文档内」值得注意的内容，区别于高亮块的「全库级重要内容」
								menu.addItem((item) =>
									item
										.setTitle("更好的仓库：加 / 去 文档划线")
										.setIcon("underline")
										.onClick(() => {
											this.toggleUnderlineSelection(editor);
										}),
								);
								// 删除线：标「觉得没用但还没决定删」的内容（原生 ~~，文档内无需新样式）
								menu.addItem((item) =>
									item
										.setTitle("更好的仓库：加 / 去 文档删除线")
										.setIcon("strikethrough")
										.onClick(() => {
											this.toggleStrikethroughSelection(editor);
										}),
								);
								menu.addItem((item) =>
									item
										.setTitle("更好的仓库：把选中文本加入待查片段（找重复片段）")
										.setIcon("search")
										.onClick(() => {
											void this.addSavedPhrase(sel, { sourcePath: file.path }).then((r) => {
												if (!r.ok) {
													new Notice(r.reason ?? "保存失败");
													return;
												}
												new Notice(
													r.truncated
														? "已加入待查片段（超长部分已截断到 500 字）"
														: "已加入待查片段，可在高级搜索「片段清单」里重跑",
												);
											});
										}),
								);
							}
				},
			),
		);

		this.statusBarEl = this.addStatusBarItem();

		// 文档划线样式（实线 / 波浪 / 荧光笔）→ 落到 body 类，CSS 据此切换
		this.applyUnderlineStyle();
		// 变更总览条：若开启「隐藏原生滚动条」，挂上 body 类
		this.applyHideNativeScrollbar();
		// 块操作的「当前块指示器」形态（默认 底色 + 左侧竖条）
		this.applyBlockOpsFocus();

		// 命令：把选中文字标为「跨文档基准」→ 随即手动扫一次全库（**唯一会自动触发扫描的入口**）
		this.addCommand({
			id: "mark-cross-doc-baseline",
			name: "更好的仓库：把选中文字标为跨文档基准（并扫描全库）",
			editorCallback: (editor: Editor) => void getCrossDoc(this).markFromSelection(editor),
		});
		// 命令：重新扫描全部基准（手动；带进度，可取消 —— 刻意不做成后台自动任务）
		this.addCommand({
			id: "rescan-cross-doc-baselines",
			name: "更好的仓库：重新扫描跨文档基准（全库，带进度）",
			callback: () => void getCrossDoc(this).rescanAll(),
		});
		// 命令：取消正在跑的跨文档扫描
		this.addCommand({
			id: "cancel-cross-doc-scan",
			name: "更好的仓库：取消跨文档扫描",
			callback: () => getCrossDoc(this).cancel(),
		});

		// 命令：块操作 · 当前块（键盘 / 无障碍入口：鼠标不是唯一入口，报告 §6.1 / §10#2）
		this.addCommand({
			id: "block-ops-current",
			name: "更好的仓库：块操作 · 当前块…",
			editorCallback: (editor: Editor) => openBlockMenuAtCursor(this, editor),
		});

		// 命令：块编辑 · 当前块（2026-10-25 加）：直接在弹窗里改光标所在块的原文。
		// 手机上手柄占着行首、光标点不进"第一个字"时，这条不用碰手柄 —— 点段落中间任意处即可。
		this.addCommand({
			id: "block-edit-current",
			name: "更好的仓库：块编辑 · 当前块…",
			editorCallback: (editor: Editor) => openBlockEditAtCursor(this, editor),
		});

		// 命令：给选中内容加 / 去 文档划线（可自行到「快捷键」里绑定）
		this.addCommand({
			id: "toggle-doc-underline",
			name: "更好的仓库：给选中内容加 / 去 文档划线",
			editorCallback: (editor: Editor) => this.toggleUnderlineSelection(editor),
		});

		// 命令：给选中内容加 / 去 文档删除线（移动端快捷命令栏可直接点）
		this.addCommand({
			id: "toggle-doc-strikethrough",
			name: "更好的仓库：给选中内容加 / 去 文档删除线",
			editorCallback: (editor: Editor) => this.toggleStrikethroughSelection(editor),
		});
		// 命令：删除当前文档内被删除线标记的内容（连同标记一起删，需确认）
		this.addCommand({
			id: "delete-strikethrough-content",
			name: "更好的仓库：删除当前文档内被删除线标记的内容",
			editorCallback: (editor: Editor) => void this.deleteStrikethroughContent(editor),
		});

		// 命令：清理异常标签（一整段话被写成标签的垃圾项），可勾选后一次性删除
		this.addCommand({
			id: "clean-anomalous-tags",
			name: "更好的仓库：清理异常标签（过长 / 含标点 / 只出现一次）",
			callback: () => {
				new TagCleanModal(this.app, this, "tag").open();
			},
		});

		// 命令：清理异常属性（莫名出现、没人用的 frontmatter 键），可勾选后一次性删除
		this.addCommand({
			id: "clean-anomalous-props",
			name: "更好的仓库：清理异常属性（过长 / 含标点 / 疑似自动生成 / 只出现一次）",
			callback: () => {
				new TagCleanModal(this.app, this, "property").open();
			},
		});

		// 命令：变更总览条 —— 在变更块之间快速跳转（Change Rail 核心能力）。
		// 快捷键 Alt+↑ / Alt+↓：单手可操作，且与编辑器默认键不冲突；也可在命令面板搜「变更」触发。
		this.addCommand({
			id: "jump-to-next-change",
			name: "更好的仓库：跳到下一个变更（变更总览条）",
			hotkeys: [{ modifiers: ["Alt"], key: "ArrowDown" }],
			editorCallback: (editor: Editor) => {
				const cm = (editor as unknown as { cm?: EditorView }).cm;
				if (cm) this.changeRuler.getStrip(cm)?.jumpByDir(1);
			},
		});
		this.addCommand({
			id: "jump-to-prev-change",
			name: "更好的仓库：跳到上一个变更（变更总览条）",
			hotkeys: [{ modifiers: ["Alt"], key: "ArrowUp" }],
			editorCallback: (editor: Editor) => {
				const cm = (editor as unknown as { cm?: EditorView }).cm;
				if (cm) this.changeRuler.getStrip(cm)?.jumpByDir(-1);
			},
		});

		// 命令：不必去点那根细条也能用（用户 2026-10-29 明确要求「提供单独触发方式」）
		this.addCommand({
			id: "change-ruler-open-list",
			name: "更好的仓库：变更总览条：打开本文变更清单",
			editorCallback: () => void this.changeRuler.openList(),
		});
		this.addCommand({
			id: "change-ruler-diagnose",
			name: "更好的仓库：变更总览条：诊断为什么没有色块",
			editorCallback: () => void this.changeRuler.diagnose(),
		});

		// 命令：钉住 / 取消钉住导航浮条（2026-10-25）
		// 默认浮条几秒后自动收；需要"一直看着第几处、共几处"时用这条钉住，再执行一次取消。
		// 钉住只作用于当前编辑器（切文件即失效），不改设置里的全局档位。
		this.addCommand({
			id: "change-ruler-pin-nav",
			name: "更好的仓库：变更导航：钉住 / 取消钉住浮条（保持显示）",
			editorCallback: (editor: Editor) => {
				const cm = (editor as unknown as { cm?: EditorView }).cm;
				const strip = cm ? this.changeRuler.getStrip(cm) : undefined;
				if (!strip) {
					new Notice("变更导航：请先在设置里开启「编辑器右侧变更总览条」");
					return;
				}
				if (!strip.hasChanges()) {
					// 没有改动可导航时钉住是空操作：说清原因，别给"已钉住"的假反馈
					new Notice("变更导航：当前文档没有检测到的改动");
					return;
				}
				const on = strip.togglePinned();
				new Notice(
					on
						? "已钉住浮条：一直显示；再执行本命令可取消"
						: "已取消钉住：浮条恢复自动收起",
				);
			},
		});

		// —— 总览条标记层：书签 / 搜索命中（2026-10-10）——
		this.addCommand({
			id: "change-ruler-toggle-bookmark",
			name: "更好的仓库：总览条 · 书签（在光标行添加 / 移除）",
			editorCallback: (editor: Editor) => {
				const cm = (editor as unknown as { cm?: EditorView }).cm;
				const file = this.app.workspace.getActiveFile();
				if (!cm || !file) return;
				const added = this.changeRuler.toggleBookmark(cm, file.path);
				new Notice(added ? "已添加书签" : "已移除书签");
			},
		});
		this.addCommand({
			id: "change-ruler-clear-bookmarks",
			name: "更好的仓库：总览条 · 清除本文全部书签",
			editorCallback: () => {
				const file = this.app.workspace.getActiveFile();
				if (!file) return;
				const n = this.changeRuler.clearBookmarks(file.path);
				new Notice(n ? `已清除 ${n} 个书签` : "本文没有书签");
			},
		});
		this.addCommand({
			id: "change-ruler-mark-selection",
			name: "更好的仓库：总览条 · 把选中内容标为搜索命中",
			editorCallback: (editor: Editor) => {
				const cm = (editor as unknown as { cm?: EditorView }).cm;
				if (!cm) return;
				const q = String(editor.getSelection() ?? "").trim();
				if (!q) {
					new Notice("请先选中要标记的内容");
					return;
				}
				this.changeRuler.setSearchQuery(cm, q);
				new Notice(`已标记「${q.length > 12 ? q.slice(0, 12) + "…" : q}」的命中处`);
			},
		});
		this.addCommand({
			id: "change-ruler-clear-search",
			name: "更好的仓库：总览条 · 清除搜索命中标记",
			editorCallback: (editor: Editor) => {
				const cm = (editor as unknown as { cm?: EditorView }).cm;
				if (cm) this.changeRuler.clearSearch(cm);
			},
		});

		// 在当前打开笔记所在位置新建编号笔记（向上追溯最近已编号祖先 + 创建前预览确认）
		this.addCommand({
			id: "new-numbered-note-current",
			name: "更好的仓库：在当前位置新建编号笔记（向上追溯）",
			callback: () => {
				void createNumberedNoteAtCurrent(this);
			},
		});

		// 启动插件时检查定时周报 / 月报推送（与真正的 git 无关）
		void this.checkScheduledReports();
		// 大改 / 重构主动提醒（每天最多一次）
		void this.checkBigEditReminder();
		this.updateStatusBar();
		void this.checkStaleOnStartup();


	}

	/** 启动检查陈旧笔记（受设置开关控制）。 */
	private async checkStaleOnStartup(): Promise<void> {
		if (!this.settings.staleReminderOnStartup) return;
		if (!this.changeSource?.getStaleNotes) return;
		try {
			const res = await this.changeSource.getStaleNotes(
				this.settings.staleThresholdDays,
			);
			if (res.notes.length > 0) {
				new Notice(
					`仓库仪表盘：有 ${res.notes.length} 篇笔记超过 ${this.settings.staleThresholdDays} 天未改动，可运行「检查陈旧笔记」回顾。`,
					10000,
				);
			}
		} catch (e) {
		  /* 忽略启动期扫描错误 */
		  swallow('main:silent', e)
		}
	}

	/**
	 * 激活指定视图（已存在则聚焦，否则新建 leaf）。
	 * 传 sidebar 时：桌面端落到左右侧栏，移动端落到对应抽屉（Obsidian 移动端同样有左右抽屉）。
	 * 不传（看板主视图）则落主区域新标签页。
	 * 不再因为「移动端无侧栏」的假设而把侧栏视图错当成主视图标签页。
	 */
	/** 更新状态栏：后端类型 + （快照模式）已追踪文件数。 */
	private updateStatusBar(): void {
		if (!this.statusBarEl) return;
		const count =
			this.backendType === "snapshot" && this.snapshot
				? ` · ${this.snapshot.getTrackedCount()} 文件`
				: "";
		this.statusBarEl.setText(
			`仓库仪表盘 · ${this.backendType === "git" ? "Git" : "快照"}${count}`,
		);
	}

	// ==================== 缓存管理（设置页调用） ====================

	/** 快照存储访问器：优先复用已挂载的快照后端实例；未挂载时按需构造并缓存一个
	 *  fallback 实例，消除各缓存管理方法里重复的 new SnapshotStore(...) 样板，
	 *  同时避免多次构造导致的内存态不共享（阶段 3 代码卫生）。
	 *  SnapshotBackend 与 SnapshotStore 方法签名一致，此处用断言统一返回类型。 */
	private get snapStore(): SnapshotStore {
		if (this.snapshot) return this.snapshot as unknown as SnapshotStore;
		if (!this.fallbackStore) {
			this.fallbackStore = new SnapshotStore(
				this.app.vault.adapter,
				this.settings.storageDir,
				this.settings.compressSnapshots,
			);
		}
		return this.fallbackStore;
	}

	/** 统计本地缓存占用（字节/快照数）。纯 Git 模式下目录为空则返回 0。 */
	async getCacheStats() {
		const stats = await this.snapStore.getCacheStats();
		// 并入 EventsStore（合并/拆分/重组事件）占用，避免「缓存>5MB」告警偏宽松（痛点12）
		const evBytes = await this.events.sizeBytes();
		stats.eventsBytes = evBytes;
		stats.totalBytes += evBytes;
		// 并入搜索内容缓存（2026-10-22）：它才是真正的大件（明文曾 22.8MB，现在 gzip 后约 1/3），
		// 以前完全没被统计 —— 用户看到"缓存很小"却占了一堆盘。
		const scBytes = await searchCacheSizeBytes(this.app.vault.adapter);
		stats.searchCacheBytes = scBytes;

		stats.totalBytes += scBytes;
		return stats;
	}

	/** 索引健康诊断（只读），供设置页缓存管理区与「索引体检」命令复用。 */
	async getDiagnose() {
		return this.snapStore.diagnose();
	}

	/** 清理孤立快照（不被任何索引引用的 blob）。 */
	async pruneCache(): Promise<number> {
		if (this.snapshot) return this.snapshot.pruneOrphanBlobs();
		const store = this.snapStore;
		const index = await store.loadIndex();
		const referenced = new Set<string>();
		for (const e of Object.values(index.files)) {
			for (const v of e.versions) referenced.add(v.blob);
		}
		return store.pruneOrphans(referenced);
	}

	/** 清理冗余基线：删除仅含 1 个（扫描基线）版本的文件快照，回收空间。 */
	async pruneRedundantBaselines(): Promise<{ files: number; bytes: number }> {
		if (this.snapshot) return this.snapshot.pruneRedundantBaselines();
		return { files: 0, bytes: 0 };
	}

	/** 主动打点：把当前所有已追踪文件的当前状态固化为新版本（内容无变化的跳过）。返回实际新增版本的文件数。 */
	async recordCheckpoint(): Promise<number> {
		if (this.snapshot) return this.snapshot.recordCheckpoint();
		return 0;
	}

	/**
	 * 回滚副本白名单：整库还原备份、时间胶囊、替换撤销清单都不是缓存，
	 * 不能被「清空缓存」连带删掉（2026-11-20 审计 S2）。
	 */
	private static isRollbackArtifact(p: string): boolean {
		const n = p.replace(/\\/g, "/");
		return (
			/\/time-travel\/backup-[^/]+$/.test(n) ||
			/\/time-travel\/\d{4}-\d{2}-\d{2}(\/|$)/.test(n) ||
			/replace-undo-[^/]+\.json$/.test(n)
		);
	}

	/** 逐文件删空目录内容：白名单跳过，空目录才 rmdir，绝不递归删根目录本身。 */
	private async removeDirPreserving(dir: string): Promise<void> {
		const adapter = this.app.vault.adapter;
		if (!(await adapter.exists(dir))) return;
		const listed = await adapter.list(dir);
		for (const f of (listed.files ?? []) as string[]) {
			if (VaultChangelog.isRollbackArtifact(f)) continue;
			await adapter.remove(f);
		}
		for (const folder of (listed.folders ?? []) as string[]) {
			const sub = folder.replace(/\\/g, "/");
			if (VaultChangelog.isRollbackArtifact(sub)) continue;
			await this.removeDirPreserving(sub);
			const rest = await adapter.list(sub);
			if (rest.files.length === 0 && rest.folders.length === 0) {
				await adapter.rmdir(sub, false);
			}
		}
	}

	/** 清空本地快照缓存，并复位快照后端内存状态（下次打开会重新扫描基线）。 */
	async clearCache(): Promise<void> {
		const raw = (this.settings.storageDir || "").trim();
		const stripped = raw
			.replace(/^[a-zA-Z]:[\\/]+/, "")
			.replace(/^[\\/]+/, "")
			.replace(/[\\/]+$/, "");
		const unsafe =
			!stripped ||
			stripped === "." ||
			stripped === ".." ||
			stripped.split(/[\\/]/).includes("..") ||
			/^[a-zA-Z]:/.test(raw) ||
			raw.startsWith("/") ||
			raw.startsWith("\\");
		if (unsafe) {
			new Notice("缓存目录指向库根或库外，已取消清理（请检查设置里的存储目录）");
			return;
		}
		await this.removeDirPreserving(normalizePath(stripped));
		if (this.snapshot) {
			this.snapshot.resetCache();
			this.updateStatusBar();
		}
	}

	/** 列举全部缓存文件（索引 + 各快照 blob）及大小/引用状态，供设置页展示。 */
	async getCacheFileList() {
		return this.snapStore.getCacheFileList();
	}

	/** 删除单个缓存文件（索引或快照 blob）。 */
	async removeCacheFile(path: string): Promise<void> {
		await this.snapStore.removeCacheFile(path);
	}

	/**
	 * 待查片段入库前的归一 + 截断（addSavedPhrase / hasSavedPhrase 共用，避免两处规则漂移）。
	 * 归一：换行 / 制表符 → 空格（「待查片段」走 indexOf 精确子串检索，跨行会失配）。
	 */
	private phraseKey(text: string): { text: string; truncated: boolean } {
		const clean = (text ?? "").replace(/[\r\n\t]+/g, " ").trim();
		const truncated = clean.length > MAX_SAVED_PHRASE;
		return { text: truncated ? clean.slice(0, MAX_SAVED_PHRASE) : clean, truncated };
	}

	/** 该文本按入库规则换算后是否已在「待查片段」清单里（供「本文重复」视图置灰「+ 待查」）。 */
	hasSavedPhrase(text: string): boolean {
		const key = this.phraseKey(text).text;
		if (!key) return false;
		return (this.settings.savedPhrases ?? []).some((x) => x.text === key);
	}

	/**
	 * 共写：新增一条待查片段（找重复片段用）。
	 * 入口有四个：高级搜索「片段清单」面板、命令、编辑器右键菜单（选中一段文本）、
	 * 「本文重复」视图的「+ 待查 / 全部加入」。统一走这里，避免各处各写一份导致去重 / 截断 / 落盘规则不一致。
	 */
	async addSavedPhrase(
		text: string,
		opts: { sourcePath?: string; note?: string } = {},
	): Promise<{ ok: boolean; reason?: string; truncated?: boolean }> {
		const { text: capped, truncated } = this.phraseKey(text);
		if (!capped) return { ok: false, reason: "文本是空的" };
		const s = this.settings;
		const list = s.savedPhrases ?? (s.savedPhrases = []);
		if (list.some((x) => x.text === capped)) return { ok: false, reason: "这个片段已经在清单里了" };
		list.unshift({
			id: `p${Date.now()}${Math.random().toString(36).slice(2, 6)}`,
			text: capped,
			createdAt: new Date().toISOString(),
			sourcePath: opts.sourcePath,
			note: opts.note,
		});
		await this.saveSettings();
		// 已打开的高级搜索视图同步刷新片段清单（避免存了却看不到）
		for (const leaf of this.app.workspace.getLeavesOfType(AI_SEARCH_VIEW_TYPE)) {
			const v = leaf.view as unknown as { refreshPhrasePanel?: () => void };
			v?.refreshPhrasePanel?.();
		}
		return { ok: true, truncated };
	}

	/** 记录一次成功导出（最近导出）。持久化到独立文件，只增不减（不再截断 30 条）。 */
	async recordExport(rec: ExportRecord): Promise<void> {
		await this.exportHistory.addRecord(rec);
		// 2026-11-10：任意出口的导出**不再推进暂存基线**。
		// 基线只由暂存区导出（advanceBaseline）/ 清空（clearStaging）按「已成功导出的文件」推进逐文件指纹；
		// 否则 baselineAt 推到 now 会把未勾选项一并吞掉（T3 复现测试锁死）。导出历史仍由 addRecord 记录。
		// 导出批次属性写入笔记（方案 v2 / M3-T5）：开启后把「导出日期·版本号·字数」写进每篇被导出笔记。
		//  fire-and-forget：不阻塞导出结果；内部已 try/catch，失败只告警不影响导出。
		void this.writeExportBatchField(rec);
	}

	/**
	 * 导出后置钩子：给本次导出的每篇笔记写「导出批次」受管字段（方案 v2 / M3-T5）。
	 *  - 仅设置开启、且 rec.files 非空时写（聚合类导出 CSV/JSON/ICS/HTML 无逐文件快照 → 不写）。
	 *  - 日期取导出记录时间；版本号/字数取导出时末态。写坏可在命令面板「撤销上次导出批次写入」回退。
	 *  - 因解法①（snapshot-backend 归一），写字段不产生新版本 → 不会把刚导出的笔记推回暂存区。
	 */
	private async writeExportBatchField(rec: ExportRecord): Promise<void> {
		try {
			if (this.settings.exportBatchFieldEnabled !== true) return;
			const files = (rec.files ?? []).filter((f) => f && f.path);
			if (!files.length) return;
			const date = dateKey(new Date(rec.at || Date.now()));
			const items: ExportBatchItem[] = [];
			for (const f of files) {
				const file = this.app.vault.getAbstractFileByPath(f.path);
				if (!(file instanceof TFile)) continue;
				items.push({ file, versionNo: f.versionNo, words: getNoteWordCount(this.app, file) });
			}
			if (!items.length) return;
			await applyExportBatch(this.app, items, {
				field: this.settings.exportBatchFieldName,
				keep: this.settings.exportBatchFieldKeep,
				date,
			});
		} catch (e) {
			console.warn("[VaultChangelog] 导出批次字段写入失败", e instanceof Error ? e.message : String(e));
		}
	}

	/**
	 * 跨插件只读（T8）：读某篇笔记的「导出批次」受管字段，解析成结构化条目（旧→新）。
	 * 超级大纲用它做「再导入判重」。**只读** frontmatter —— 绝不写盘、不触发任何写入流程。
	 * 未开启功能 / 无该字段 / 文件不存在 → 返回 []。
	 */
	readExportBatchEntries(path: string): ParsedBatchEntry[] {
		if (!path) return [];
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) return [];
		const fm = this.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined;
		const field = this.settings.exportBatchFieldName || DEFAULT_EXPORT_BATCH_FIELD;
		return parseBatchList(fm?.[field]);
	}

	/** 跨插件只读（T8）：该篇最近一次导出条目（{date, versionNo, words}），无则 null。 */
	lastExportBatchOf(path: string): ParsedBatchEntry | null {
		const list = this.readExportBatchEntries(path);
		return list.length ? list[list.length - 1] : null;
	}

	/**
	 * 跨插件只读（T8）：该篇自上次导出后是否「未变过」。
	 * 判据 = 导出批次末条的 versionNo == 当前最新版本号（versions 时间倒序，[0] 即最新）。
	 * 返回 null 表示无从判断（未开功能 / 无批次记录 / 旧数据无版本号 / 后端不可用）——调用方应保守处理。
	 */
	async isUnchangedSinceExport(path: string): Promise<boolean | null> {
		const last = this.lastExportBatchOf(path);
		if (!last || last.versionNo == null) return null;
		const src = this.changeSource;
		if (!src) return null;
		try {
			const h = await src.getFileHistory(path);
			const cur = h?.versions?.[0]?.versionNo;
			if (cur == null) return null;
			return cur === last.versionNo;
		} catch {
			return null;
		}
	}

	/**
	 * 解析「上次导出时间」：供暂存区首启播种基线使用。
	 * 1. 优先取新导出记录存储（ExportHistoryStore，仅增不减）的最新一条；
	 * 2. 回退：解析导出日志文件（仓库变动导出/_导出日志.md）顶部「## 日期」条目（最新导出）。
	 * 都拿不到返回 null（调用方退回「启用时刻」）。
	 */
	async resolveLastExportTime(): Promise<string | null> {
		const recs = this.exportHistory.getAll();
		if (recs.length) return recs[0].at;
		try {
			const logPath = resolveExportLogPath(this.settings.exportDir);
			if (await this.app.vault.adapter.exists(logPath)) {
				const raw = await this.app.vault.adapter.read(logPath);
				// 导出日志顶部（第一条 ##）即最新导出；本地时间无时区，按本地解析。
				const m = raw.match(/^##\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})/m);
				if (m) {
					const d = new Date(m[1].replace(" ", "T") + ":00");
					if (!Number.isNaN(d.getTime())) return d.toISOString();
				}
			}
		} catch (e) {
		  /* 回退失败则交给调用方 */
		  swallow('main:silent', e)
		}
		return null;
	}

	/**
	 * 同步导出记录的归档存在性标记（不再删除任何记录）。
	 * 历史修复（2026-08-07）：原实现会在归档被清理后把记录直接删掉，导致记录凭空消失。
	 * 导出记录是历史事实，应只增不减。现委托 ExportHistoryStore 仅打/清 `archivedMissing` 标记。
	 */
	async syncExportRecords(): Promise<void> {
		await this.exportHistory.syncArchiveFlags();
	}

	/** 调整保留上限后立即对全部文件执行一次清理。 */
	enforceRetentionNow(): void {
		// 设置面板滑块/输入框每次按键都会触发本方法，而 enforceRetentionAll 会遍历全部文件，
		// 高频重复执行（每次输入字符都全量清理）会造成明显卡顿。此处用 400ms 防抖合并，
		// 用户停止输入后才真正执行一次，兼顾即时生效与性能。
		if (this.enforceRetentionTimer) {
			clearTimeout(this.enforceRetentionTimer);
		}
		this.enforceRetentionTimer = setTimeout(() => {
			this.enforceRetentionTimer = null;
			if (this.snapshot) {
				this.snapshot.enforceRetentionAll();
				// 容量硬上限裁剪（异步，失败静默）
				void this.snapshot.enforceStorageCap().catch(() => {});
			}
			// 联动备份清理（按当前设置阈值，低频率，防抖内执行无碍）
			void cleanBackups(this.app.vault.adapter, this.settings.storageDir).catch(() => {});
		}, 400);
	}

	/** 删除一条待查片段（供高级搜索「片段清单」调用，统一落盘）。 */
	async removeSavedPhrase(id: string): Promise<void> {
		const s = this.settings;
		s.savedPhrases = (s.savedPhrases ?? []).filter((x) => x.id !== id);
		await this.saveSettings();
	}

	/** 重命名一条待查片段的备注名。 */
	async renameSavedPhrase(id: string, note: string): Promise<void> {
		const s = this.settings;
		const hit = (s.savedPhrases ?? []).find((x) => x.id === id);
		if (!hit) return;
		hit.note = note.trim() || undefined;
		await this.saveSettings();
	}

	/** 获取三类自动备份的统计（_重组备份/_恢复备份/time-travel/backup-*）。 */
	async getBackupStats() {
		return getBackupStats(this.app.vault.adapter, this.settings.storageDir);
	}

	/** 手动清理冗余备份（命令面板 / 设置页调用），返回删除条目数。 */
	async cleanRedundantBackups(opts?: { maxAgeDays?: number; keepLatestPerDir?: number }): Promise<number> {
		return cleanBackups(this.app.vault.adapter, this.settings.storageDir, opts);
	}

	/** 把本地快照存储目录与 vault 内导出目录追加进 vault 根 .gitignore（幂等），避免被 git 跟踪提交。 */
	private async ensureStorageGitignored(): Promise<void> {
		const adapter = this.app.vault.adapter;
		const p = normalizePath(".gitignore");
		let text = "";
		try {
			text = await adapter.read(p);
		} catch (e) {
		  /* 尚无 .gitignore */
		  swallow('main:silent', e)
		}
		// 待追加的目录：快照存储目录 + vault 内相对导出目录（绝对路径写外部磁盘，无需忽略）
		const entries: string[] = [];
		const pushEntry = (dir: string) => {
			const norm = dir.replace(/^\.?[/\\]+/, "").replace(/[/\\]+$/g, "");
			if (norm) entries.push(`${norm}/`);
		};
		pushEntry(this.settings.storageDir);
		const exportDir = (this.settings.exportDir ?? "").trim();
		const isAbsolute =
			/^[a-zA-Z]:[\\/]/.test(exportDir) || exportDir.startsWith("/");
		if (exportDir && !isAbsolute) pushEntry(exportDir);

		const lines = text.split(/\r?\n/);
		const need = entries.filter(
			(entry) =>
				!lines.some(
					(l) =>
						l.trim() === entry ||
						l.trim() === `/${entry}` ||
						l.trim() === entry.replace(/\/$/, ""),
				),
		);
		if (need.length === 0) return;

		// 写入 .gitignore 可能触发 vault 事件，抑制记录以免污染快照历史
		this.snapshot?.markSuppress(p);
		const comment = "# 仓库仪表盘 本地快照存储（含文件历史，勿提交）";
		let appended = text.length && !text.endsWith("\n") ? text + "\n" : text;
		if (!lines.some((l) => l.trim().startsWith("#") && l.includes("仓库仪表盘"))) {
			appended += comment + "\n";
		}
		appended += need.join("\n") + "\n";
		try {
			await adapter.write(p, appended);
		} catch (e) {
		  /* 忽略写入失败（如不可写） */
		  swallow('main:silent', e)
		}
	}

	/**
	 * 收集文件管理器（File Explorer）当前选中的文件。
	 * 用于右键菜单「批量添加属性/标签」支持多选。
	 * 若取不到任何选中项，返回空数组（调用方回退到单文件）。
	 */
	private collectFileExplorerSelection(): TFile[] {
		const out: TFile[] = [];
		try {
			const leaves = this.app.workspace.getLeavesOfType("file-explorer");
			for (const leaf of leaves) {
				const view = leaf.view as unknown as {
					fileItems?: Record<string, { file: TAbstractFile; selfEl?: HTMLElement }>;
				};
				const items = view?.fileItems;
				if (!items) continue;
				for (const key of Object.keys(items)) {
					const entry = items[key];
					const isSelected = entry.selfEl
						? entry.selfEl.classList.contains("is-selected") ||
						  entry.selfEl.classList.contains("nav-file-tag-selected")
						: false;
					if (isSelected && entry.file instanceof TFile) out.push(entry.file);
				}
				if (out.length) break;
			}
		} catch (e) {
		  /* 取不到选中态就回退到单文件 */
		  swallow('main:silent', e)
		}
		return out;
	}

	public async activateView(
		type: string,
		sidebar?: "left" | "right",
	): Promise<void> {
		// 视图入口埋点：唯一激活入口，覆盖命令面板 / 功能菜单 / 侧栏按钮所有调用方。
		void recordUsage(this, "view", type);
		try {
			const { workspace } = this.app;
			const existing = workspace.getLeavesOfType(type);
			// 已存在该视图的 leaf：直接激活复用，避免每次打开都 detach+重建（这正是「打开很慢」的根因）。
			if (existing.length > 0) {
				if (sidebar) {
					// 只复用「已在目标侧栏」的 leaf。主区里那个旧 leaf **不算可用**——
					// 否则用户点了「左侧栏」却复用了主区标签页，永远挪不进侧栏
					// （2026-10-12 实测：卡片工作台第 1 期加了左侧栏命令却毫无反应，就是这个原因）。
					const inSide = existing.filter((l) => this.isSidebarLeaf(l, sidebar));
					if (inSide.length > 0) {
						const leaf = inSide[0];
						await leaf.setViewState({ type, active: true });
						workspace.revealLeaf(leaf);
						return;
					}
					// 目标侧栏没有 → 迁走全部残留，落到下方统一创建
					for (const l of existing) {
						try {
							l.detach();
						} catch (e) {
						  /* 忽略单个 detach 失败 */
						  swallow('main:silent', e)
						}
					}
				} else {
					// 主视图**不能**复用停在侧栏里的旧 leaf：视图 side 改为 main 后，
					// 旧布局残留的侧栏 leaf 会让用户点了命令却仍旧开在侧栏（2026-09-28）。
					const usable = existing.filter((l) => !this.isSidebarLeaf(l));
					if (usable.length > 0) {
						const leaf = usable[0];
						await leaf.setViewState({ type, active: true });
						workspace.revealLeaf(leaf);
						return;
					}
					// 只剩侧栏残留：迁走它们，避免「TAB 开了、侧栏还留一个」
					for (const l of existing) {
						if (!this.isSidebarLeaf(l)) continue;
						try {
							l.detach();
						} catch (e) {
						  /* 忽略单个 detach 失败 */
						  swallow('main:silent', e)
						}
					}
				}
			}
			// 侧栏视图：用 Obsidian 官方栏位 leaf API（getLeftLeaf/getRightLeaf）最稳，
			// 不会误落到主区域新标签页；ensureSideLeaf 仅作辅助尝试。
			if (sidebar) {
				const leaf = await this.openSidebarLeafSafe(type, sidebar);
				if (leaf) {
					await leaf.setViewState({ type, active: true });
					workspace.revealLeaf(leaf);
					return;
				}
			}
			// 主视图：开成独立标签页，避免顶掉当前正在编辑的笔记。
			// 已有同类型 leaf 时上面已复用，这里只在确实没有时才新建 tab。
			const leaf = workspace.getLeaf("tab");
			if (!leaf) return;
			await leaf.setViewState({ type, active: true });
			workspace.revealLeaf(leaf);
		} catch (e) {
			// 任何异常都不向上抛（避免未捕获 Promise rejection 拖垮 Obsidian 宿主）。
			logError("[VaultChangelog] 打开视图失败（已安全吞掉） " + type, e instanceof Error ? e.message : String(e));
		}
	}

	/**
	 * 文档内点击划线后同步侧栏「文档标记」视图：已开则滚到对应项并短暂高亮。
	 * 不 import UnderlineView 类（避免循环依赖），改用 getViewType() 判定视图实例。
	 *
	 * `openIfClosed`：面板没开时是否顺手打开。**点击划线弹动作条的场景传 false** ——
	 * 点一下划线就弹出一个侧栏面板，和新弹的动作条挤在一起太吵；想看列表自己去开面板。
	 */
	public scrollUnderlineInSidebar(
		line: number,
		text: string,
		openIfClosed = true,
		kind?: "u" | "strike",
	): void {
		const apply = (leaf: WorkspaceLeaf | undefined) => {
			const view = leaf?.view as
				| {
						getViewType?: () => string;
						scrollToItem?: (l: number, t: string, k?: "u" | "strike") => void;
				  }
				| undefined;
			if (view?.getViewType?.() === UNDERLINE_VIEW_TYPE) {
				// kind 必须透传：侧栏默认只显示「划线」，不传它定位**删除线**时永远找不到（BH-33）
				view.scrollToItem?.(line, text, kind);
			}
		};
		const existing = this.app.workspace.getLeavesOfType(UNDERLINE_VIEW_TYPE);
		if (existing.length > 0) {
			apply(existing[0]);
			return;
		}
		if (!openIfClosed) return;
		void this.activateView(UNDERLINE_VIEW_TYPE, "right").then(() => {
			apply(this.app.workspace.getLeavesOfType(UNDERLINE_VIEW_TYPE)[0]);
		});
	}

	/**
	 * 弹出「划线动作条」：复制 / 移除划线 / 引用（用户 2026-10-06 提的交互）。
	 * 编辑模式与阅读模式共用，差异只有「怎么移除」——调用方把 remove 传进来
	 * （编辑模式给 CM6 事务，可撤销；阅读模式给文件改写）。
	 */
	public openUnderlineMenu(req: {
		x: number;
		y: number;
		item: UnderlineItem;
		heading?: string;
		/** 次要动作行（如「定位侧栏」/「编辑」）；阅读模式不给（没有编辑器可落光标） */
		extra?: { label: string; title: string; run: () => void }[];
		remove: () => void | Promise<void>;
	}): void {
		const item = req.item;
		// 一句话里的类型名：文案必须跟着类型走（删除线上写「移除划线」会让人以为动错了地方）
		const kindName = item.kind === "strike" ? "删除线" : "划线";
		// 侧栏已开着就跟过去（不顺手打开面板，见 scrollUnderlineInSidebar 的说明）
		this.scrollUnderlineInSidebar(item.line, item.text, false, item.kind);
		const fallback = this.app.workspace.getActiveFile()?.basename ?? "";
		showUnderlineMenu({
			x: req.x,
			y: req.y,
			text: item.text,
			heading: req.heading,
			removeLabel: `移除${kindName}`,
			extra: req.extra,
			actions: {
				copy: () => this.copySnippet(item.text, `已复制${kindName}内容`),
				remove: req.remove,
				quote: () =>
					this.copySnippet(
						buildQuoteText(req.heading, item.text, fallback),
						`已复制引用（大纲名称 + ${kindName}内容）`,
					),
			},
		});
	}

	/** 复制文本并给出明确反馈（成功 / 失败都要说，不能静默）。 */
	private async copySnippet(text: string, okMsg: string): Promise<void> {
		const ok = await copyTextToClipboard(text);
		new Notice(ok ? okMsg : "复制失败：当前环境不允许访问剪贴板");
	}

	/**
	 * leaf 是否停在左/右侧栏抽屉里 —— 用于识别「改了视图 side 但旧布局仍残留」的情况。
	 * 与 reconcile* 系列一致：用 getRoot() 与 workspace.leftSplit/rightSplit 比较，
	 * 不读取私有 children 结构，避免布局异常时抛错。
	 */
	private isSidebarLeaf(leaf: WorkspaceLeaf, side?: "left" | "right"): boolean {
		try {
			const root = leaf.getRoot();
			if (root === this.app.workspace.leftSplit) return side ? side === "left" : true;
			if (root === this.app.workspace.rightSplit) return side ? side === "right" : true;
			return false;
		} catch {
			return false;
		}
	}

	/**
	 * 启动迁移：清掉「catalog 里已改为主视图、但旧布局仍停靠在侧栏」的 leaf。
	 *
	 * 场景（2026-09-28）：收件箱由右侧栏改为 TAB 主视图，用户持久化的工作区里
	 * 仍留着侧栏 leaf —— 不清理的话重启后侧栏还挂着一个旧的，且 activateView
	 * 会优先复用它，导致「点了命令却仍旧开在侧栏」。
	 */
	private migrateMainViewsOutOfSidebar(): void {
		try {
			const { workspace } = this.app;
			for (const v of VIEW_CATALOG) {
				if (v.side !== "main") continue;
				for (const leaf of workspace.getLeavesOfType(v.type)) {
					if (!this.isSidebarLeaf(leaf)) continue;
					try {
						leaf.detach();
					} catch (e) {
					  /* 忽略单个 detach 失败 */
					  swallow('main:silent', e)
					}
				}
			}
		} catch (e) {
		  /* 布局异常时绝不阻塞启动 */
		  swallow('main:silent', e)
		}
	}

	/**
	 * 安全地获取一个指向指定侧栏的 leaf。优先用 getLeftLeaf/getRightLeaf（最稳），
	 * 失败再尝试 ensureSideLeaf；任何异常都返回 null（绝不抛出，避免崩溃）。
	 */
	private async openSidebarLeafSafe(
		type: string,
		side: "left" | "right",
	): Promise<WorkspaceLeaf | null> {
		const { workspace } = this.app;
		try {
			// getLeftLeaf/getRightLeaf 是 Obsidian 最稳定的侧栏 leaf 创建 API，
			// 保证落在该侧栏抽屉内（split=false 表示若已有则复用，不新分割）。
			const leaf =
				side === "left"
					? workspace.getLeftLeaf(false)
					: workspace.getRightLeaf(false);
			if (leaf) return leaf;
		} catch (e) {
		  /* 回落 ensureSideLeaf */
		  swallow('main:silent', e)
		}
		try {
			const leaf = await workspace.ensureSideLeaf(type, side, {
				active: true,
				split: false,
			});
			if (leaf) return leaf;
		} catch (e) {
		  /* 返回 null */
		  swallow('main:silent', e)
		}
		return null;
	}

	/**
	 * 书架视图改变阅读状态后，通知阅读画像视图刷新（若存在）。
	 * 由 BookshelfView.onSet 调用，实现双向联动。
	 */
	readingProfileRefresh(): void {
		try {
			const leaves = this.app.workspace.getLeavesOfType(READING_PROFILE_VIEW_TYPE);
			for (const leaf of leaves) {
				const view = leaf.view;
				if (view instanceof ReadingProfileView) {
					view.refresh();
				}
			}
		} catch (e) {
		  /* 静默：阅读画像未打开时无需处理 */
		  swallow('main:silent', e)
		}
	}

	/**
	 * 阅读画像视图要求跳转并定位到书架视图中的指定笔记。
	 * 若书架已打开，则直接定位；否则打开书架后定位。
	 */
	async focusBookshelfNote(path: string): Promise<void> {
		let view: BookshelfView | null = null;
		try {
			const leaves = this.app.workspace.getLeavesOfType(BOOKSHELF_VIEW_TYPE);
			if (leaves.length > 0) {
				const v = leaves[0].view;
				if (v instanceof BookshelfView) view = v;
			}
		} catch (e) {
		  /* ignore */
		  swallow('main:silent', e)
		}
		if (!view) {
			await this.activateView(BOOKSHELF_VIEW_TYPE); // 未打开则先拉起书架
			const leaves = this.app.workspace.getLeavesOfType(BOOKSHELF_VIEW_TYPE);
			if (leaves.length > 0) {
				const v = leaves[0].view;
				if (v instanceof BookshelfView) view = v;
			}
		}
		if (view) view.locateNote(path);
	}

	/**
	 * 打开书架并预设筛选（P1-2，2026-12-05）：首页「未读有块」下钻入口。
	 * 书架已开就复用当前标签，没有才新拉一个；找不到实例就只打开书架，不报错。
	 */
	public async openBookshelfWithFilter(preset: {
		read?: "all" | "未读" | "在读" | "已读" | "优先";
		hasBlock?: boolean;
	}): Promise<void> {
		let view: BookshelfView | null = null;
		try {
			const leaves = this.app.workspace.getLeavesOfType(BOOKSHELF_VIEW_TYPE);
			const first = leaves[0]?.view;
			if (first instanceof BookshelfView) view = first;
		} catch (e) {
			swallow('main:bookshelf-preset-find', e)
		}
		if (!view) {
			await this.activateView(BOOKSHELF_VIEW_TYPE);
			const leaves = this.app.workspace.getLeavesOfType(BOOKSHELF_VIEW_TYPE);
			const first = leaves[0]?.view;
			if (first instanceof BookshelfView) view = first;
		}
		try {
			view?.applyFilterPreset(preset);
		} catch (e) {
			swallow('main:bookshelf-preset-apply', e)
		}
	}

	/**
	 * 移动端清理：把被错误落到主区域的侧栏视图（变动浏览器 / 变动面板）移回对应抽屉。
	 * 桌面端持久化布局在移动端还原时，自定义侧栏视图常被错误塞进主区域标签页，
	 * 导致「两个侧栏视图都变成主视图标签页、看板视图找不到」。此处只移除错位的 leaf，
	 * 用户再次打开时会由 ensureSideLeaf 正确落到抽屉。
	 */
	/**
	 * 报障闭环：把「环境 / 规模 / 脱敏设置 / 最近错误」拼成一段可复制文本。
	 * 不写盘、不改库：唯一副作用是剪贴板 + 一条 Notice。
	 */
	async copyDiagnosticsBundle(): Promise<void> {
		try {
			const all = this.app.vault.getAllLoadedFiles();
			let totalBytes = 0;
			for (const f of all) {
				const size = (f as { stat?: { size?: number } }).stat?.size;
				if (typeof size === "number") totalBytes += size;
			}
			const folders = all.filter((f) => (f as { children?: unknown }).children !== undefined).length;
			const platform = Platform.isMobile
				? Platform.isIosApp
					? "ios / 移动端"
					: Platform.isAndroidApp
						? "android / 移动端"
						: "mobile / 移动端"
				: Platform.isMacOS
					? "macos / 桌面端"
					: Platform.isWin
						? "windows / 桌面端"
						: Platform.isLinux
							? "linux / 桌面端"
							: "未知 / 桌面端";
			const report = buildDiagnosticsReport({
				env: {
					pluginId: this.manifest.id,
					pluginVersion: this.manifest.version,
					obsidianVersion: String((this.app as { apiVersion?: string | number }).apiVersion ?? ""),
					platform,
					isMobile: Platform.isMobile,
					vaultName: this.app.vault.getName(),
				},
				scale: {
					markdownFiles: this.app.vault.getMarkdownFiles().length,
					folders,
					totalBytes,
				},
				settings: this.settings as unknown as Record<string, unknown>,
				errors: ErrorLogManager.getInstance().getAll(),
				now: new Date().toLocaleString(),
			});
			await navigator.clipboard.writeText(report);
			new Notice(`诊断包已复制（${report.length} 字符，不含笔记正文）。直接粘贴给作者即可。`, 8000);
		} catch (e) {
			console.error("[diagnostics] 生成诊断包失败:", e);
			new Notice("生成诊断包失败，详情见控制台。");
		}
	}

	private reconcileMobileSidebarViews(): void {
		if (!Platform.isMobile) return;
		const { workspace } = this.app;
		const remap: Array<[string, "left" | "right"]> = [
			[EXPLORER_VIEW_TYPE, "left"],
			[PANEL_VIEW_TYPE, "right"],
		];
		for (const [type] of remap) {
			for (const leaf of workspace.getLeavesOfType(type)) {
				const root = leaf.getRoot();
				if (root !== workspace.leftSplit && root !== workspace.rightSplit) {
					leaf.detach();
				}
			}
		}
	}

	/**
	 * 桌面端清理：历史版本用 split:true 打开侧栏视图，会与同侧文件浏览器形成「垂直分割」
	 * （explorer 只显下半屏）。重载后把这类已持久化的半屏布局还原为「标签页兄弟」形式，
	 * 使侧栏视图占满整个侧栏高度。
	 */
	private reconcileDesktopSidebarSplit(): void {
		if (Platform.isMobile) return;
		const { workspace } = this.app;
		const remap: Array<[string, "left" | "right"]> = [
			[EXPLORER_VIEW_TYPE, "left"],
			[PANEL_VIEW_TYPE, "right"],
		];
		for (const [type, side] of remap) {
			const leaves = workspace.getLeavesOfType(type);
			if (leaves.length === 0) continue;
			const dock = side === "left" ? workspace.leftSplit : workspace.rightSplit;
			// 仅当侧栏视图 leaf「不在」对应侧栏抽屉内（被错位到主区域）时才重新归位，
			// 不读取 dock.children 私有结构，避免布局异常时抛错。
			let misplaced = false;
			for (const leaf of leaves) {
				const root = leaf.getRoot();
				if (root !== dock) {
					misplaced = true;
					break;
				}
			}
			if (!misplaced) continue;
			for (const leaf of leaves) {
				try {
					leaf.detach();
				} catch (e) {
				  /* 忽略 */
				  swallow('main:silent', e)
				}
			}
			void this.activateView(type, side).catch(() => {});
		}
	}

	/**
	 * 依据设置策略重新探测并锁定后端类型，实例化对应 ChangeSource。
	 * 策略变化时（设置页）也调用此方法。
	 */
	async reconcileBackend(): Promise<void> {
		const gitAvailable = await detectGitAvailable(this.app);
		const type = resolveBackendType(
			this.settings.backendStrategy,
			gitAvailable,
			Platform.isDesktop,
		);
		const downgraded =
			this.settings.backendStrategy === "git" && type === "snapshot";
		this.backendType = type;
		this.store.setBackend(type);

		if (type === "git") {
			try {
				if (!this.git) {
					const runner = new (await import("./backends/git-runner")).GitRunner(
						this.app,
					);
					if (!(await runner.resolveRepo())) {
						throw new Error("非 git 仓库");
					}
					this.git = new GitBackend(this.app, this.settings, runner);
					await this.git.init();
				}
				this.changeSource = this.git;
			} catch {
				// git 不可用（多发生在策略强制 git 但实际无仓库）：降级快照
				if (!this.snapshot) {
					this.snapshot = new SnapshotBackend(this.app, this.settings);
					this.snapshot.onHealed = () => this.store.refresh();
					// 后台初始化：init 含 loadIndex + 自愈等重活，不阻塞 onload，
					// 否则大库启动时 onload 长时间 pending → Obsidian 报「插件加载慢/卡死」。
					void this.snapshot.init().then(() => {
						void this.snapshot!.ensureBaseline().then(() => {
							this.store.refresh();
							this.updateStatusBar();
						});
					});
				}
				this.changeSource = this.snapshot;
				this.backendType = "snapshot";
				}
		}
		if (type === "snapshot") {
			if (!this.snapshot) {
				this.snapshot = new SnapshotBackend(this.app, this.settings);
				this.snapshot.onHealed = () => this.store.refresh();
				// 后台初始化：init（loadIndex + 自愈）与 ensureBaseline 都在后台跑，
				// 不阻塞 onload，避免大库启动时 Obsidian 长时间卡在「正在加载插件」。
				void this.snapshot.init().then(() => {
					void this.snapshot!.ensureBaseline().then(() => {
						this.store.refresh();
						this.updateStatusBar();
					});
				});
			}
			this.changeSource = this.snapshot;
		}

		if (downgraded) {
			new Notice("仓库仪表盘：已降级为快照模式（当前环境无 git 仓库）");
		}
		// 确保本地快照存储目录被 git 忽略，避免用户误提交私有历史数据
		void this.ensureStorageGitignored();
	}

	/** 注册 vault 文件事件：快照模式记录变更，所有事件经中央 store 触发 UI 重算。 */
	private registerVaultEvents(): void {
		// 捕获箱：全局默认落箱。窄触发（仅库根目录的 Markdown）+ 总开关
		// （settings.capture.routeNewFiles），出问题可在设置里一键关掉回到原生行为。
		registerCaptureRouting(this);
		this.app.workspace.onLayoutReady(() => {
			// 布局就绪后再建立基线快照：此时 vault 文件已全部加载，
			// 避免插件 onload 阶段 getFiles() 返回空列表被误判为「已扫描」，
			// 导致历史文件（如 2025 文档）永不入库、看板只剩今天的实时改动。
			if (this.snapshot) {
				void this.snapshot.ensureBaseline().then(() => {
					this.store.refresh();
					this.updateStatusBar();
				});
			}
			this.registerEvent(
				this.app.vault.on("create", (f: TAbstractFile) => {
					// 大纲条目自动收录（导入/复制进来的 md）：聚合防抖后弹预览框，
					// 按文档内大纲标题建条目，date = 文件 ctime 日（导入日）
					this.outlineCapture?.onFileCreate(f);
					void this.snapshot?.handleCreate(f);
					// Git 后端无 handleCreate 钩子：手动对新建文件打新增时间戳（受内嵌时间戳开关控制）
					if (f instanceof TFile && this.backendType === "git") {
						void this.git?.stampNewFile(f.path);
					}
					// 编年史：挂在这里而非后端内部，保证 Git 与 Snapshot 两条链路都记得到
					if (f instanceof TFile) chronicle.fileCreated(f.path);
					this.git?.invalidateCache();
					this.refreshStoreIfNote(f);
				}),
			);
			// 粘贴收录：从别处复制一大段含多个大纲标题的文本粘进文档时，按标题自动建条目
			// （默认静默 + 可撤销；只解析粘贴的这段文本，不读文档；编辑文档时的增量补收见 vault.on("modify")）
			// ⚠️ obsidian 类型声明里没有 editor-paste（运行时确实有）：局部断言后注册
			const pasteWs = this.app.workspace as unknown as {
				on(
					ev: "editor-paste",
					cb: (evt: ClipboardEvent, editor: Editor, view: MarkdownView) => void,
				): unknown;
			};
			this.registerEvent(
				pasteWs.on("editor-paste", (evt, editor, view) => {
					this.outlineCapture?.onPaste(evt, editor, view);
				}) as never,
			);
			this.registerEvent(
				this.app.vault.on("modify", (f: TAbstractFile) => {
					// 大纲条目自动收录：编辑文档时补收「真正新增」的大纲标题（增量、静默、带当天日期），
					// 不抢跑导入预览框（运行时内部已对 create 聚合窗口 / 弹框中 的文件做跳过）
					this.outlineCapture?.onFileModify(f);
					this.snapshot?.handleModify(f);
					if (f instanceof TFile) chronicle.fileEdited(f.path);
					// 行内块引用：本文件重入索引（锚点 + 反向引用），改完重画（含「被 N 处引用」角标）。
					// 防抖 250ms：编辑期间连续保存不风暴，也不打扰打字手感。
					if (f instanceof TFile && f.extension === "md") {
						scheduleBlockRefRefresh(this, f.path);
					}
					// 跨文档片段索引：只重算这一篇（增量），改完重画角标
					if (f instanceof TFile && this.fragIndex?.isBuilt) {
						void this.fragIndex.refreshPath(f.path).then(() => notifyFragBadge(this));
					}
					// 排版整理：「保存即整理」模式(schedule) 才在 modify 触发；
					// 「退出笔记时整理」模式走 onActiveLeafChange，这里不触发，避免打断打字。
					if (f instanceof TFile) this.linter?.onModify(f);
					this.git?.invalidateCache();
					this.refreshStoreIfNote(f);
				}),
			);
			this.registerEvent(
				this.app.vault.on("delete", (f: TAbstractFile) => {
					void this.snapshot?.handleDelete(f);
					if (f instanceof TFile) chronicle.fileDeleted(f.path);
					// 行内块引用：删掉它贡献的锚点与反向引用条目，并重画（角标可能因此消失）
					if (f instanceof TFile) {
						getBlockRefRuntime(this).index.removeFile(f.path);
						getBlockRefRuntime(this).lines.delete(f.path);
						notifyBlockRefRedraw(this);
					}
					if (f instanceof TFile && this.fragIndex?.isBuilt) {
						void this.fragIndex.refreshPath(f.path).then(() => notifyFragBadge(this));
					}
					this.git?.invalidateCache();
					this.refreshStoreIfNote(f);
				}),
			);
			this.registerEvent(
				this.app.vault.on("rename", (f: TAbstractFile, oldPath: string) => {
					void this.snapshot?.handleRename(f, oldPath);
					// 大纲条目 / 基线跟着改名搬家（否则条目指着旧路径，点跳转打不开）
					void this.outlineCapture?.onFileRename(f, oldPath);
					if (f instanceof TFile) chronicle.fileRenamed(f.path, oldPath);
					// 行内块引用：改名 = 旧路径剔除 + 新路径重入（引用短链写法不受影响，但反向索引要换键）
					if (f instanceof TFile) {
						getBlockRefRuntime(this).index.removeFile(oldPath);
						getBlockRefRuntime(this).lines.delete(oldPath);
						void refreshBlockRefFiles(this, [f.path]);
					}
					// 改名 = 旧路径剔除 + 新路径加入
					if (f instanceof TFile && this.fragIndex?.isBuilt) {
						void this.fragIndex
							.refreshPath(oldPath)
							.then(() => this.fragIndex.refreshPath(f.path))
							.then(() => notifyFragBadge(this));
					}
					// 手动拖拽 / 移动已编号文件后，按新父目录重挂编号（需开启开关，且不在整理台自身改名期间）
					if (
						f instanceof TFile &&
						!this.suppressRenameRenumber &&
						this.settings.autoOrganize?.numbering.renumberOnManualMove
					) {
						void this.autoRenumberOnMove(f);
					}
					this.git?.invalidateCache();
					this.refreshStoreIfNote(f);
				}),
			);
		});
	}

	/** 手动移动已编号文件后，按新父目录重挂编号前缀（仅当开关开启且文件本身已带合法编号）。 */
	private async autoRenumberOnMove(file: TFile): Promise<void> {
		const cfg = this.settings.autoOrganize?.numbering;
		if (!cfg || !cfg.renumberOnManualMove) return;
		const res = planRenameRenumber(this.app, file, cfg);
		if (!res.ok) return;
		// 目标已存在同名文件则放弃，绝不覆盖
		if (this.app.vault.getAbstractFileByPath(normalizePath(res.to))) return;
		try {
			await this.app.fileManager.renameFile(file, normalizePath(res.to));
		} catch (e) {
		  /* 与目标冲突或被其它操作抢先，忽略即可 */
		  swallow('main:silent', e)
		}
	}

	/**
	 * 对外数据 API：供 Dataview / JS 片段在笔记里聚合本插件数据。
	 * 用法：app.plugins.plugins["vault-changelog"].getApi()
	 */
	getApi() {
		const src = this.changeSource;
		return {
			backendType: () => this.backendType,
			settings: () => this.settings,
			getMonthEntries: (month: string) => src?.getMonthEntries(month),
			getFileChanges: (opts: {
				month: string;
				day?: string;
				statuses?: string[];
			}) => src?.getFileChanges(opts as any),
			getFileHistory: (path: string) => src?.getFileHistory(path),
			getFileContent: (ref: string, path: string) =>
				src?.getFileContent(ref, path),
			getStreak: () => src?.getStreak?.(),
			getStaleNotes: (days: number) => src?.getStaleNotes?.(days),
			// 跨插件只读（T8）：暴露「文件导出批次」受管字段，供超级大纲做再导入判重。
			// 全部只读；调用方（他插件）拿不到时按 null / [] 保守处理。
			exportBatchFieldName: () => this.settings.exportBatchFieldName || DEFAULT_EXPORT_BATCH_FIELD,
			getExportBatch: (path: string) => this.readExportBatchEntries(path),
			getLastExportBatch: (path: string) => this.lastExportBatchOf(path),
			isUnchangedSinceExport: (path: string) => this.isUnchangedSinceExport(path),
		};
	}

	/** 计算某日期所属的「日」键（YYYY-MM-DD），供日报/旬报/日志等命令复用。 */
	dayKey(d: Date): string {
		return dateKey(d);
	}

	/** 取数后打开「每日变动日志」弹窗（ribbon 与命令面板共用）。 */
	/** 打开变动日志模态（按当前选中月份展示每日变动记录）。供命令面板复用。 */
	async openChangelogLog(): Promise<void> {
		const src = this.changeSource;
		if (!src) {
			new Notice("后端未就绪");
			return;
		}
		try {
			const month = this.dayKey(new Date()).slice(0, 7);
			const changes = await src.getFileChanges({ month });
			new ChangelogLogModal(this.app, src, this.store, changes).open();
		} catch (e) {
			new Notice("读取变动日志失败：" + (e instanceof Error ? e.message : String(e)));
		}
	}

	/** 收集最近 days 天的全部变动（跨月）。 */
	private async collectRecent(days: number): Promise<FileChange[]> {
		const src = this.changeSource;
		if (!src) return [];
		const to = new Date();
		const from = new Date(to.getTime() - days * 86400000);
		const fromS = this.dayKey(from);
		const toS = this.dayKey(to);
		const out: FileChange[] = [];
		let [y, m] = fromS.slice(0, 7).split("-").map(Number);
		const end = toS.slice(0, 7);
		for (;;) {
			const month = monthKey(new Date(y, m - 1, 1));
			const ch = await src.getFileChanges({ month });
			for (const c of ch) {
				const day = c.timestamp.slice(0, 10);
				if (day >= fromS && day <= toS) out.push(c);
			}
			if (month >= end) break;
			m++;
			if (m > 12) {
				m = 1;
				y++;
			}
		}
		return out;
	}

	/** 启动插件时检查周报 / 月报是否到期并推送摘要通知。 */
	private naturalWeekKey(d: Date): string {
		// ISO 周：以周四所在周编号（周一为周首），用于自然周触发
		const dt = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
		const dayNum = dt.getUTCDay() || 7;
		dt.setUTCDate(dt.getUTCDate() + 4 - dayNum); // 移到本周周四
		const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
		const week = Math.ceil(
			((dt.getTime() - yearStart.getTime()) / 86400000 + 1) / 7,
		);
		return `${dt.getUTCFullYear()}-W${week}`;
	}

	private naturalMonthKey(d: Date): string {
		return `${d.getFullYear()}-${d.getMonth()}`;
	}

	private async checkScheduledReports(): Promise<void> {
		if (!this.changeSource) return;
		const now = new Date();
		if (this.settings.weeklyReport) {
			const last = this.settings.lastWeeklyReport
				? new Date(this.settings.lastWeeklyReport)
				: null;
			// 自然周：跨 ISO 周才推送；首次开启仅建立基线，不立即弹报（避免冷启动打扰）
			const curKey = this.naturalWeekKey(now);
			const lastKey = last ? this.naturalWeekKey(last) : null;
			if (lastKey === null) {
				this.settings.lastWeeklyReport = now.toISOString();
				await this.saveSettings();
			} else if (curKey !== lastKey) {
				await this.sendReport(7, "周报");
				this.settings.lastWeeklyReport = now.toISOString();
				await this.saveSettings();
			}
		}
		if (this.settings.monthlyReport) {
			const last = this.settings.lastMonthlyReport
				? new Date(this.settings.lastMonthlyReport)
				: null;
			// 自然月：跨自然月才推送；首次开启仅建立基线，不立即弹报
			const curKey = this.naturalMonthKey(now);
			const lastKey = last ? this.naturalMonthKey(last) : null;
			if (lastKey === null) {
				this.settings.lastMonthlyReport = now.toISOString();
				await this.saveSettings();
			} else if (curKey !== lastKey) {
				await this.sendReport(30, "月报");
				this.settings.lastMonthlyReport = now.toISOString();
				await this.saveSettings();
			}
		}
	}

	private async sendReport(days: number, label: string): Promise<void> {
		const ch = await this.collectRecent(days);
		let added = 0;
		let modified = 0;
		let net = 0;
		for (const c of ch) {
			if (c.status === "added") added++;
			else if (c.status === "modified") modified++;
			net += c.netWords || 0;
		}

		// 「存为笔记」：把富摘要写进 vault（可回看 / 可检索），而不是只弹一条通知
		let notePath: string | null = null;
		if (this.settings.reportAsNote) {
			notePath = await this.writeReportNote(ch, label, added, modified, net, days);
		}

		if (!this.settings.reportAsNote || this.settings.reportAlsoNotice) {
			const notice = new Notice(
				`仓库仪表盘 ${label}（近 ${days} 天）：新增 ${added} · 修改 ${modified} · 净字数 ${net}。${
					notePath ? "已存为笔记。" : "点击查看看板。"
				}`,
				15000,
			);
			const btn = notice.noticeEl.createEl("button", {
				text: notePath ? "打开笔记" : "打开看板",
			});
			btn.addEventListener("click", () => {
				if (notePath) void this.app.workspace.openLinkText(notePath, "/", false).catch(() => {});
				else void this.activateView(DASHBOARD_VIEW_TYPE).catch(() => {});
			});
		}
	}

	/** 把周 / 月报的富摘要写成 vault 里的一篇笔记（目录自动创建；同名加时间戳，绝不覆盖）。 */
	private async writeReportNote(
		ch: FileChange[],
		label: string,
		added: number,
		modified: number,
		net: number,
		days: number,
	): Promise<string | null> {
		try {
			const now = new Date();
			const period =
				label === "月报"
					? `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`
					: this.naturalWeekKey(now);
			const title = label === "月报" ? `仓库月报-${period}` : `仓库周报-${period}`;
			const md = buildWeeklyDigestMd(
				{ weekChanges: ch, todayStr: dateKey(now) },
				`${title}（近 ${days} 天 · 新增 ${added} · 修改 ${modified} · 净字数 ${net}）`,
			);
			const folder = normalizePath(this.settings.reportFolder || "_仓库周报").replace(
				/^\/+|\/+$/g,
				"",
			);
			if (folder && !this.app.vault.getAbstractFileByPath(folder)) {
				await this.app.vault.createFolder(folder);
			}
			let path = folder ? `${folder}/${title}.md` : `${title}.md`;
			if (this.app.vault.getAbstractFileByPath(path)) {
				const stamp = `${String(now.getHours()).padStart(2, "0")}${String(
					now.getMinutes(),
				).padStart(2, "0")}`;
				path = folder ? `${folder}/${title}-${stamp}.md` : `${title}-${stamp}.md`;
			}
			await this.app.vault.create(path, md);
			return path;
		} catch (e) {
			console.warn("[vault-changelog] 报告存为笔记失败：", e);
			return null;
		}
	}

	/** 大改 / 重构主动提醒：近 24h 内有「大改」的文档，每天最多汇总提醒一次。 */
	private async checkBigEditReminder(): Promise<void> {
		if (!this.changeSource || !this.settings.bigEditRemind) return;
		const last = this.settings.lastBigEditRemindAt
			? new Date(this.settings.lastBigEditRemindAt).getTime()
			: 0;
		if (Date.now() - last < 24 * 60 * 60 * 1000) return; // 24h 去重
		try {
			const recent = await this.collectRecent(1);
			const big = detectBigEdits(recent, { words: this.settings.bigEditWords });
			if (!big.length) return;
			const names = big
				.slice(0, 3)
				.map((c) => `《${(c.path.split("/").pop() ?? c.path).replace(/\.md$/i, "")}》`)
				.join("、");
			const notice = new Notice(
				`有 ${big.length} 篇文档发生大改：${names}${big.length > 3 ? " 等" : ""}。点击查看。`,
				12000,
			);
			const btn = notice.noticeEl.createEl("button", { text: "打开看板" });
			btn.addEventListener("click", () =>
				void this.activateView(DASHBOARD_VIEW_TYPE).catch(() => {}),
			);
			this.settings.lastBigEditRemindAt = new Date().toISOString();
			await this.saveSettings();
		} catch (e) {
			console.warn("[vault-changelog] 大改提醒检查失败：", e);
		}
	}

	/**
	 * 给选中内容加 / 去「文档划线」（<u>…</u>）。
	 * 仅当前文档内的轻量标记：不建索引、不落盘、不进任何跨文件统计
	 * （全库级重要内容由高亮块插件负责，二者定位互斥）。
	 */
	private toggleUnderlineSelection(editor: Editor): void {
		const sel = editor.getSelection();
		if (!sel || !sel.trim()) return;
		editor.replaceSelection(toggleUnderlineText(sel));
	}

	/**
	 * 给选中内容加 / 去「文档删除线」（~~…~~）。
	 * 与划线同理：仅当前文档内的轻量标记；用 toggle 防重复嵌套。
	 */
	private toggleStrikethroughSelection(editor: Editor): void {
		const sel = editor.getSelection();
		if (!sel || !sel.trim()) return;
		editor.replaceSelection(toggleStrikethroughText(sel));
	}

	/**
	 * 删除当前文档内**被删除线标记的内容**（连同 ~~ 标记一起删，保留其余正文）。
	 * 破坏性：先弹出确认框（展示处数 + 约略字数），确认后再从后往前逐段删除，
	 * 避免多段删除时下标错位截断正文。可依赖 Obsidian 撤销恢复。
	 */
	private async deleteStrikethroughContent(editor: Editor): Promise<void> {
		const file = this.app.workspace.getActiveFile();
		if (!file) return;
		const content = await this.app.vault.read(file);
		const marks = extractStrikethroughs(content);
		if (!marks.length) {
			new Notice("当前文档没有删除线标记");
			return;
		}
		const chars = marks.reduce((s, m) => s + underlineCharCount(m.text), 0);
		new StrikeDeleteModal(this.app, marks.length, chars, async () => {
			let result = content;
			// 从后往前删：高下标先处理，不影响低下标的位置
			for (const m of [...marks].sort((a, b) => b.from - a.from)) {
				const inner = result
					.slice(m.from, m.to)
					.replace(/^~~/, "")
					.replace(/~~$/, "");
				result = result.slice(0, m.from) + inner + result.slice(m.to);
			}
			await this.app.vault.modify(file, result);
			new Notice(`已删除 ${marks.length} 处删除线内容`);
		}).open();
	}

	/** 把「文档划线样式 / 列表字号 / 默认行数」落到 body 上（类 + CSS 变量），CSS 据此呈现。 */
	applyUnderlineStyle(): void {
		const style = this.settings.underlineStyle ?? "line";
		for (const s of ["line", "dashed", "marker"]) {
			document.body.classList.toggle(`vc-ul-style-${s}`, s === style);
		}
		const fontMap: Record<string, string> = { small: "12px", normal: "13px", large: "15px" };
		document.body.style.setProperty(
			"--vc-ul-font",
			fontMap[this.settings.underlineFontSize ?? "normal"] ?? "13px",
		);
		const rows = this.settings.underlineClampRows ?? 2;
		const rowsVal = rows === 3 || rows === 5 ? rows : 2;
		for (const r of [2, 3, 5]) {
			document.body.classList.toggle(`vc-ul-rows-${r}`, r === rowsVal);
		}
		document.body.style.setProperty("--vc-ul-clamp", String(rowsVal));
	}

	/**
	 * 块操作「当前块指示器」：两个**可叠加**的开关 → 两个 body 类，CSS 据此切。
	 *   · 微高亮底色（默认开）：关掉 = `vc-bh-tint-off`（把编辑器背景让给重复片段色块 /
	 *     总览条行背景 / 划线 —— 都在吃背景）；
	 *   · 左侧竖条（默认关，可叠加）：基线已有 2px 细线；打开 = `vc-bh-bar` 加粗到 3px。
	 * 只**加**类、不互斥，所以 CSS 里两条都是独立的一条规则，不会"切了 A 忘了同步 B"。
	 */
	applyBlockOpsFocus(): void {
		document.body.classList.toggle("vc-bh-tint-off", this.settings.blockOpsFocusTint === false);
		document.body.classList.toggle("vc-bh-bar", this.settings.blockOpsFocusBar === true);
	}

	/** 变更总览条：按设置隐藏 / 恢复编辑器原生滚动条（body 类，CSS 据此生效）。 */
	applyHideNativeScrollbar(): void {
		document.body.classList.toggle(
			"vc-hide-native-scrollbar",
			this.settings.changeRulerHideNativeScrollbar === true,
		);
	}

	/**
	 * 把错误日志接到插件目录下的 `error-log.json`（2026-10-16）。
	 *
	 * 为什么读写放在 main.ts 而不是 core/log.ts：core/log 是纯逻辑模块，
	 * 被数据层与 node 单测直接 import；一旦在那里 import obsidian（window/document），
	 * 相关单测会因 "window is not defined" 全线失败。所以这里只注入两个钩子。
	 *
	 * ⚠ 钩子内部**刻意不写任何 console 输出**：console.error/warn 已被
	 * registerGlobalErrorCapture 劫持并回写日志，日志读写失败若再打 console，
	 * 就是「写日志失败 → 记一条日志 → 再写失败」的无限自我喂养。
	 */
	private setupErrorLogPersistence(): void {
		const logDir = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
		const logPath = `${logDir}/error-log.json`;
		const manager = ErrorLogManager.getInstance();

		manager.setPersistHooks({
			load: async () => {
				try {
					const adapter = this.app.vault.adapter;
					if (!(await adapter.exists(logPath))) return [];
					const parsed = JSON.parse(await adapter.read(logPath)) as { entries?: ErrorLogEntry[] };
					return Array.isArray(parsed?.entries) ? parsed.entries : [];
				} catch {
					// 文件损坏/不可读：静默回退空日志（见上方"不写 console"的理由）
					return [];
				}
			},
			save: async (entries) => {
				await this.app.vault.adapter.write(
					logPath,
					JSON.stringify({ version: 1, entries }, null, 2),
				);
			},
		});

		void manager.loadPersisted();
	}

	/** 全局错误捕获：旁路写入错误日志面板，不阻塞原有逻辑。 */
	/**
	 * 只有笔记内容变化才广播 store（01-5 收窄触发源）：
	 * 图片 / PDF / .obsidian 配置等非 md 文件的增删改不影响标签树、知识地图等订阅视图，
	 * 之前一律 refresh() 会让它们每秒级空转重画。
	 */
	private refreshStoreIfNote(f: TAbstractFile): void {
		if (f instanceof TFile && f.extension === "md") this.store.refresh();
	}
	private globalCleanup: Array<() => void> = [];
	private registerGlobalErrorCapture(): void {
		// 1. console.error / console.warn 旁路记录（保存原引用，onunload 还原，避免劫持其他插件/内核日志）
		const origErr = console.error.bind(console);
		const origWarn = console.warn.bind(console);
		const hookedErr = (...args: unknown[]) => {
			try {
				const msg = args.map(a =>
					typeof a === "string" ? a : (a instanceof Error ? `${a.message}\n${a.stack}` : JSON.stringify(a))
				).join(" ");
				logError("console.error", msg.slice(0, 4000));
			} catch (e) {
			  /* 日志失败绝不影响业务 */
			  swallow('main:silent', e)
			}
			// 一律转发：静默只作用于"是否写本插件面板"，不吞掉其它插件打到控制台的报错（X-1）
			origErr(...args);
		};
		const hookedWarn = (...args: unknown[]) => {
			try {
				const msg = args.map(a =>
					typeof a === "string" ? a : (a instanceof Error ? a.message : JSON.stringify(a))
				).join(" ");
				logWarn("console.warn", msg.slice(0, 2000));
			} catch (e) {
			  /* ignore */
			  swallow('main:silent', e)
			}
			origWarn(...args);
		};
		console.error = hookedErr;
		console.warn = hookedWarn;
		this.globalCleanup.push(() => {
			// 只有当"当前这个钩子仍是自己装的"时才还原：三个插件同时挂钩子时，
			// 先加载者若直接还原，会把后加载者仍需要的钩子抹掉（X-1）。
			if (console.error === hookedErr) console.error = origErr;
			if (console.warn === hookedWarn) console.warn = origWarn;
		});

		// 2. 未捕获异常 / Promise rejection（保存句柄，onunload 移除，避免插件重载后监听叠加）
		//    兜底：除写入错误日志外，限频（8s 内至多一次）弹 Notice，让静默失败对用户可见。
		let lastErrToastAt = 0;
		const surfaceErr = (title: string) => {
			const now = Date.now();
			if (now - lastErrToastAt < 8000) return; // 限频，避免刷屏
			lastErrToastAt = now;
			new Notice(`${title}（详见「错误与运行日志」）`, 6000);
		};
		// T3（2026-11-25）：三个插件都挂全局错误钩子，导致同一错误被记进三份账本。
		// 只过滤「明确属于别的插件」的堆栈；本插件抛出的错误可能没有 plugin 前缀，不能误杀。
		const isForeignError = (text: string): boolean =>
			/plugin:(obsidian-highlight-blocks|heading-duplicate-detector|测试重复大纲)/.test(text);
		const onErr = (ev: ErrorEvent) => {
			try {
				const detail = ev.error instanceof Error ? `${ev.error.message}\n${ev.error.stack}` : ev.message;
				if (isForeignError(`${detail} ${ev.filename}`)) return;
				logError(`uncaught: ${ev.message}`, `${detail}\n@ ${ev.filename}:${ev.lineno}:${ev.colno}`.slice(0, 4000));
				surfaceErr("发生未捕获错误");
			} catch (e) {
			  /* ignore */
			  swallow('main:silent', e)
			}
		};
		const onRej = (ev: PromiseRejectionEvent) => {
			try {
				const r = ev.reason;
				const msg = r instanceof Error ? `${r.message}\n${r.stack}` : String(r);
				if (isForeignError(msg)) return;
				logError("unhandledrejection", msg.slice(0, 4000));
				surfaceErr("有异步操作失败");
			} catch (e) {
			  /* ignore */
			  swallow('main:silent', e)
			}
		};
		window.addEventListener("error", onErr);
		window.addEventListener("unhandledrejection", onRej);
		this.globalCleanup.push(() => {
			window.removeEventListener("error", onErr);
			window.removeEventListener("unhandledrejection", onRej);
		});
	}

	async onunload(): Promise<void> {
		// X-2：先同步摘掉本插件的视图标签页（复用 registry 收集的类型，不手写清单），
		// 放在所有 await 之前，避免落盘卡住时残留空白面板。
		try {
			for (const viewType of REGISTERED_VIEW_TYPES) {
				this.app.workspace.detachLeavesOfType(viewType);
			}
		} catch (e) {
		  /* ignore */
		  swallow('main:silent', e)
		}
		// 使用轨迹：退出时强制落盘（跳过 5s 去抖窗口，避免丢最后几次打开）
		void this.usage?.flush();
		if (this.enforceRetentionTimer) {
			clearTimeout(this.enforceRetentionTimer);
			this.enforceRetentionTimer = null;
		}
		// 补全的 IME 监听挂在 document 上，不摘掉会在插件重载后重复叠加
		try { this.completionSuggest?.detach(); } catch (e) {
		  /* ignore */
		  swallow('main:silent', e)
		}
		// 排版整理：清掉待执行的防抖定时器
		this.linter?.dispose();
		// 确保最后一笔导出记录已落盘（X-3：逐个兜底，任一处失败不跳过后续清理）
		try { await this.exportHistory?.dispose(); } catch (e) {
		  /* ignore */
		  swallow('main:silent', e)
		}
		// 领域词表：确保最后一笔写入落盘
		try { await this.domains?.dispose(); } catch (e) {
		  /* ignore */
		  swallow('main:silent', e)
		}
		// 中央 store 清理：清除 300ms 刷新防抖定时器，避免跨视图泄漏（M6）
		this.store?.dispose();
		// 卸载前等待快照落盘完成：把仍在防抖窗口内的待记录编辑与脏路径全部写盘，
		// 避免 Obsidian 卸载超时窗口内的最近改动丢失（M5）。注意：先 flush 再 dispose，
		// 否则 dispose 清空 modifyTimers 会导致待记录的编辑丢失。
		try { await this.snapshot?.flush(); } catch (e) {
		  /* 卸载期落盘失败不阻塞 */
		  swallow('main:silent', e)
		}
		this.snapshot?.dispose();
		// 审计日志落盘：取消防抖定时器并立即落盘，避免插件关闭时未落盘的审计条目丢失
		try { await auditLog.dispose(); } catch (e) {
		  /* ignore */
		  swallow('main:silent', e)
		}
		// 编年史落盘：同上，避免刚记下的生命周期事实丢失
		try { await chronicle.dispose(); } catch (e) {
		  /* ignore */
		  swallow('main:silent', e)
		}
		// 阅读会话采集：停表并落盘最后一笔
		try { getReadingSessionService()?.stop(); } catch (e) {
		  /* ignore */
		  swallow('main:silent', e)
		}
		// 错误日志落盘：取消防抖窗口立即写盘，避免丢掉本次会话最后几条（先 flush 再还原 console）
		try { await ErrorLogManager.getInstance().flush(); } catch (e) {
		  /* ignore */
		  swallow('main:silent', e)
		}
		// 还原全局劫持（console 覆写 + window 错误监听），防止插件重载/禁用后泄漏与污染其他插件日志
		for (const fn of this.globalCleanup) {
			try { fn(); } catch (e) {
			  /* ignore */
			  swallow('main:silent', e)
			}
		}
		this.globalCleanup = [];
	}

	/** 把「阅读会话」相关设置同步到采集服务（设置页改动即时生效）。 */
	reconfigureReadingSession(): void {
		const svc = getReadingSessionService();
		if (!svc) return;
		svc.configure({
			enabled: this.settings.readingSessionEnabled,
			idleCapMs: Math.max(1, this.settings.readingIdleCapMin || 5) * 60 * 1000,
			retentionDays: this.settings.readingSessionRetentionDays,
		});
	}

	/** 启用原生文件浏览器增强：建装饰层 + 后台扫全库数真字数（扫完增量重算）。 */
	enableExplorerEnhance(): void {
		if (this.explorerEnhance) return;
		this.explorerEnhance = new ExplorerEnhance(this);
		this.explorerEnhance.enable();
		// 逐文件回调必须去抖：scanAll 对每篇笔记都会回调一次，849 篇 × 全库重算+
		// 全树重装饰会在同一同步任务里把主线程冻结（文件列表长时间空白）。
		void this.wordScanner
			.scanAll(() => this.explorerEnhance?.scheduleRefresh())
			.then(() => this.explorerEnhance?.refresh());
	}

	/** 设置变更回调：开关切换 / 字数格式变化后刷新或启停。 */
	applyExplorerEnhance(): void {
		if (this.settings.explorerEnhance) {
			if (!this.explorerEnhance) this.enableExplorerEnhance();
			else this.explorerEnhance.refresh();
		} else {
			this.explorerEnhance?.disable();
			this.explorerEnhance = undefined;
		}
	}

	/**
	 * data.json 读坏了：把坏文件改名留证（rename 不可用则复制），再用默认设置启动。
	 * 只在真的抛错时调用；改名成功后下次启动就读不到旧文件 → 不会再反复抛。
	 */
	private async quarantineBrokenSettings(err: unknown): Promise<void> {
		const dir = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
		const path = normalizePath(`${dir}/data.json`);
		const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
		const target = `${path}.corrupt-${ts}`;
		const adapter = this.app.vault.adapter;
		let kept = false;
		try {
			if (await adapter.exists(path)) {
				try {
					await adapter.rename(path, target);
					kept = true;
				} catch (e) {
					// 同步盘 / 移动端 rename 可能失败 → 复制一份留证，原文件不动
					try {
						await adapter.copy(path, target);
						kept = true;
					} catch (e2) {
						swallow("main:quarantine-settings-copy", e2);
					}
					swallow("main:quarantine-settings-rename", e);
				}
			}
		} catch (e) {
			swallow("main:quarantine-settings-exists", e);
		}
		const detail = err instanceof Error ? err.message : String(err);
		logWarn(
			"设置文件损坏，已按默认设置启动",
			kept ? `原文件留证：${target}；原因：${detail}` : `留证失败；原因：${detail}`,
		);
		new Notice(
			kept
				? `更好的仓库：设置文件损坏，已备份为 data.json.corrupt-${ts}，本次以默认设置启动。`
				: "更好的仓库：设置文件损坏且无法备份，本次以默认设置启动。",
			8000,
		);
	}

	async loadSettings(): Promise<void> {
		// 2026-12-06（B-3）：loadData() 内部是「读文件 + JSON.parse」，data.json 半截或损坏时
		// 会抛（或静默返回 null）。原来没有任何包裹：抛了会打断 onload，插件半个都装不上，
		// 用户只看到「插件加载失败」，设置也拿不回来。这里改成：抛了 → 坏文件改名留证 +
		// Notice + 按默认值启动；返回 null 也当损坏处理（可能被清空过）。
		let saved: Partial<VaultChangelogSettings> | null = null;
		try {
			saved = (await this.loadData()) as Partial<VaultChangelogSettings> | null;
		} catch (e) {
			await this.quarantineBrokenSettings(e);
			saved = null;
		}
		this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
		// 频道视图（2026-11-22）：Object.assign 是浅合并，老 data.json 里没有这几项时
		// 会保持 undefined（模板里有、但 saved 不带）；这里逐项兜底，防止视图里读到 undefined。
		if (!Array.isArray(this.settings.channels)) this.settings.channels = [];
		if (!this.settings.channelMuted || typeof this.settings.channelMuted !== "object") {
			this.settings.channelMuted = {};
		}
		if (!this.settings.channelPrefs || typeof this.settings.channelPrefs !== "object") {
			this.settings.channelPrefs = {};
		}
		if (!this.settings.channelViewCounts || typeof this.settings.channelViewCounts !== "object") {
			this.settings.channelViewCounts = {};
		}
		if (!this.settings.channelPeekCounts || typeof this.settings.channelPeekCounts !== "object") {
			this.settings.channelPeekCounts = {};
		}
		// 排版整理：旧数据没有这一块 → 补默认；已有的则按字段逐项兜底（防止半截数据）。
		this.settings.linter = normalizeLinterSettings(this.settings.linter);
		// 摘录自动分流：同上。⚠️ 必须逐字段兜底——Object.assign 是浅合并，
		// 老 data.json 里若有个残缺的 refactorRouting，它会整体覆盖默认对象，
		// 于是 threshold / routeRoot 之类字段变成 undefined，执行层直接算出诡异路径。
		this.settings.refactorRouting = normalizeRefactorRouting(this.settings.refactorRouting);
		// 判重阈值下限：老库里被设成 4 的会在中文里「处处重复」（用户 2026-10-06 报「把『郑州商城』
		// 四个字当成重复的」）。旧值一次性夹到下限并落盘，避免「设置页显示 4、行为按 8」的错位。
		const savedDupMin = this.settings.docDupMinLength;
		const fixedDupMin =
			Number.isFinite(savedDupMin) && savedDupMin >= DOC_DUP_MIN_FLOOR
				? Math.floor(savedDupMin)
				: DOC_DUP_MIN_FLOOR;
		if (fixedDupMin !== savedDupMin) {
			this.settings.docDupMinLength = fixedDupMin;
			void this.saveSettings();
		}
		// 迁移：搜索历史由 string[] 升级为 SearchHistoryItem[]（支持置顶）。
		this.settings.searchHistory = normalizeSearchHistory(this.settings.searchHistory);
		// 把「默认在读周期」注入阅读状态模块（模块级变量，避免改动所有调用点签名）。
		setDefaultReadingPlanDays(this.settings.defaultReadingPlanDays);
		// 迁移：editorTimeTravelEmbed 曾同时管「隐形时间戳注释」与「新建文件可见标记」两件事。
		// 拆分后，已开启过的老用户保持可见标记仍开启（行为不变），之后两者可各自独立开关。
		if (shouldInheritStampMarker(saved)) {
			this.settings.stampNewFileMarker = true;
			void this.saveSettings();
		}
		// 迁移：总览条默认侧别由「靠右」改为「靠左」（右侧常被悬浮大纲 / minimap 占用）。
		// 只改 DEFAULT_SETTINGS 对老库无效（data.json 优先），故必须走一次性迁移；
		// 迁过之后用户在设置里的手动选择被永久尊重（切换会置位 changeRulerSideMigrated）。
		if (shouldMigrateChangeRulerSideToLeft(saved)) {
			this.settings.changeRulerSide = "left";
			this.settings.changeRulerSideMigrated = true;
			void this.saveSettings();
		}
		// 迁移：「本文重复」编辑器内高亮默认由「关」改为「开」（用户实测"复制内容测试没有任何变化"，
		// 根因就是这个开关默认关、且藏在设置页第三层）。同 changeRulerSide：只改默认值对老库无效。
		if (shouldMigrateDocDupHighlightToOn(saved)) {
			this.settings.docDupHighlight = true;
			this.settings.docDupHighlightMigrated = true;
			void this.saveSettings();
		}
		// 迁移：块操作「当前块指示器」由互斥三档（both/bar/off）改成两个可叠加开关
		// （底色默认开 + 竖条默认关）。只改 DEFAULT_SETTINGS 对老库无效（data.json 优先）。
		if (migrateBlockOpsFocusStyle(saved)) void this.saveSettings();
		// 迁移：移动端手柄由"开/关触摸带"改成三档（始终可见 / 仅当前块 / 关）。
		// 2026-10-20 起移动端不再单占左侧一列，改画在段落行首（有首行缩进时借缩进的位置）。
		if (migrateBlockOpsMobileHandles(saved)) void this.saveSettings();
		// 迁移：旧默认导出目录（隐藏的 .repo-dashboard/exports）升级为可见的非隐藏目录，
		// 避免用户已有 data.json 一直往隐藏文件夹写、文件管理器看不到。
		const LEGACY_EXPORT_DIR = ".repo-dashboard/exports";
		if ((this.settings.exportDir ?? "").trim() === LEGACY_EXPORT_DIR) {
			this.settings.exportDir = DEFAULT_EXPORT_DIR;
			void this.saveSettings();
		}
		// 兜底：vault 内相对导出目录必须加入忽略名单，防止老数据/外部修改导致
		// 移动端或快照把它当成仓库内容写入历史版本（绝对路径走外部磁盘，跳过）。
		const exportDir = (this.settings.exportDir ?? "").trim();
		const isAbsolute =
			/^[a-zA-Z]:[\\/]/.test(exportDir) || exportDir.startsWith("/");
		if (exportDir && !isAbsolute) {
			const folders = this.settings.ignoreFolders ?? [];
			if (
				!folders.some(
					(f) => exportDir === f || exportDir.startsWith(f + "/"),
				)
			) {
				this.settings.ignoreFolders = [...folders, exportDir];
				void this.saveSettings();
			}
		}
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	/**
	 * 打开本插件的设置页（可指定落到哪个分区）。
	 * 走 Obsidian 内部 API `app.setting.openTabById`，缺环境下静默降级。
	 */
	openSettingsTab(preferredTab?: string): void {
		try {
			const anyApp = this.app as unknown as {
				setting?: {
					pluginTabs?: Array<{ id?: string; preferredTab?: string }>;
					openTabById?: (id: string) => void;
				};
			};
			const tab = anyApp.setting?.pluginTabs?.find((t) => t?.id === this.manifest.id);
			if (tab && preferredTab) tab.preferredTab = preferredTab;
			anyApp.setting?.openTabById?.(this.manifest.id);
		} catch (e) {
		  /* 内部 API 变动时不阻断调用方 */
		  swallow('main:silent', e)
		}
	}

	/** 刷新书架视图（供整理计划弹窗关闭后调用）。 */
	bookshelfRefresh(): void {
		try {
			const leaves = this.app.workspace.getLeavesOfType(BOOKSHELF_VIEW_TYPE);
			for (const leaf of leaves) {
				const view = leaf.view;
				if (view instanceof BookshelfView) view.refresh();
			}
		} catch (e) {
		  /* 静默：书架未打开时无需处理 */
		  swallow('main:silent', e)
		}
	}
}
