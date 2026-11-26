// 统一数据模型：UI 层（三视图 + Modal）唯一消费的数据契约。
// 所有后端（GitBackend / SnapshotBackend）都必须将数据转换为这些类型后再交给 UI，
// UI 不感知数据来自 git 命令还是本地快照。

/**
 * 变动状态四态：
 *  - added / deleted / renamed：文件级变动（文件出现、消失、改名），与字数增减无关；
 *  - modified：内容级变动（字数增或减），由胶囊进一步细分为「润色 / 大改」。
 */
export type ChangeStatus = "added" | "modified" | "deleted" | "renamed";

export type BackendType = "git" | "snapshot";

/** 某一天的聚合变更（用于热力图 + 统计卡 + 日报表）。 */
export interface DayEntry {
	date: string; // YYYY-MM-DD
	totalChanges: number; // added + modified + deleted + renamed（含未提交 WORKING）
	added: number;
	modified: number;
	deleted: number;
	renamed: number;
}

/** 单个文件的变更记录（用于按日日志、过滤、状态着色）。 */
export interface FileChange {
	path: string; // 相对 vault 根
	status: ChangeStatus;
	addedLines: number;
	removedLines: number;
	/** 该次变动的相对字数净变化：新增=+全文数；删除=-全文数；修改=本版字数-上版字数。 */
	netWords?: number;
	/** 该次变动时文件的当前总字数（最新版本字数），供浏览器按文件夹聚合，避免逐文件取历史。 */
	words?: number;
	timestamp: string; // ISO 8601
	ref: string; // commit hash（Git）| 快照 id（Snapshot）| "WORKING"（未提交工作区变更）
	author?: string; // 仅 GitBackend 有
	/**
	 * 上一版本的 ISO 时间戳（本次变动的对比基线）。
	 * undefined = 无上一版本（该文件在此次变动时才首次创建）。
	 * 由后端在取数时顺带产出，供 UI 显示「基线日期」而无需逐文件再查历史。
	 */
	prevTimestamp?: string;
	/**
	 * 当天该文件除内容变动外，还发生过「重命名 / 移动」（合并到同一行时保留此标记）。
	 * 仅用于在同一行额外显示「⇄ 改名」小标记，不改变主胶囊（主胶囊仍反映内容级变动）。
	 */
	renamed?: boolean;
	/**
	 * 该次变动对应的单调递增版本号（第几次改动），由后端在取数时顺带产出。
	 * 快照后端直接取版本索引；git 后端按提交序反查。无版本元数据时为 undefined（UI 不显示）。
	 */
	versionNo?: number;
}

/** 单文件版本链中的一个版本。 */
export interface FileVersion {
	ref: string; // 同上；WORKING 视为当前工作区
	/** 单调递增版本号（第几次改动）：快照后端持久化于索引，git 后端按提交序生成；旧数据/未升级为 undefined。 */
	versionNo?: number;
	timestamp: string;
	addedLines: number;
	removedLines: number;
	words: number; // 该版本字数（Git: git show <ref>:<path> 分词；Snapshot: 快照字数）
	message?: string; // GitBackend: commit message；SnapshotBackend: 手动标签
	author?: string; // 仅 GitBackend 有
	/** 内容是否仍可读取；false=blob 已被冗余基线回收（仅存元数据）。undefined 视为 true。 */
	hasContent?: boolean;
}

/** 单文件完整历史（驱动六·四 Modal）。 */
export interface FileHistory {
	path: string;
	currentStatus: ChangeStatus;
	versions: FileVersion[];
}

/**
 * ChangeSource：后端抽象层接口。
 * GitBackend（Phase 3）与 SnapshotBackend（Phase 2）实现同一接口，
 * UI / 中央 store 只依赖本接口，不感知具体后端。
 */
/** 时间旅行：某日期结束时单个文件的状态。 */
export interface VaultFileState {
	path: string;
	/** 该日末态（用于颜色/图标）。 */
	status: ChangeStatus;
	/** 可取历史内容的版本引用；不存在（当日之后才创建或当日已删除）则为 undefined。 */
	ref?: string;
	/** 该日该文件是否已存在（false=当日之后才创建，或当日末态为删除）。 */
	existedAtDate: boolean;
	/**
	 * 该版本内容是否仍可读取。false=blob 已被冗余基线回收（仅存元数据），
	 * 还原/导出/预览必须跳过，否则会把真实文件写成空内容。
	 * undefined 视为 true（git 后端等始终可读）。
	 */
	hasContent?: boolean;
}

/** 时间旅行：某日期整个 vault 的文件状态快照。 */
export interface VaultStateAtDate {
	date: string;
	states: VaultFileState[];
}

/** 陈旧笔记条目。 */
export interface StaleNote {
	path: string;
	/** 最后变动 ISO 时间。 */
	lastChange: string;
	/** 距今天数。 */
	daysSince: number;
	/** 该文件当前字数。 */
	words: number;
}

/** 陈旧笔记扫描结果。 */
export interface StaleResult {
	thresholdDays: number;
	notes: StaleNote[];
}

/** 写作打卡统计。 */
export interface StreakInfo {
	/** 截至今天连续写作天数。 */
	current: number;
	/** 历史最长连续天数。 */
	best: number;
	/** 有写作活动的天数。 */
	activeDays: number;
}

export interface ChangeSource {
	readonly type: BackendType;

	/** 某月每天的 DayEntry（含未提交，用于热力图 + 统计卡 + 日报表）。 */
	getMonthEntries(month: string): Promise<DayEntry[]>;

	/**
	 * 统一周期查询：以 Period（month/week/range）为唯一入参取数，
	 * 替代视图层各自拼 selectedMonth + weekFilter 的前端过滤。
	 * 后端负责把 Period 翻译成「扫哪些 month 桶 + 日期边界」（见 utils/period）。
	 */
	queryChanges(
		period: import("./utils/period").Period,
		opts?: { statuses?: ChangeStatus[] },
	): Promise<FileChange[]>;

	/** 文件变更列表，支持按天 / 按状态过滤。 */
	getFileChanges(opts: {
		month: string;
		day?: string;
		statuses?: ChangeStatus[];
	}): Promise<FileChange[]>;

	/** 单文件版本链（驱动六·四 Modal）。 */
	getFileHistory(path: string): Promise<FileHistory>;

	/** 某版本全文内容（查看用）。 */
	getFileContent(ref: string, path: string): Promise<string>;

	/** 恢复某版本内容到工作区。 */
	restoreVersion(ref: string, path: string): Promise<void>;

	/**
	 * 恢复前安全网：把文件「当前实时内容」固化为一条新快照（modified 版本）。
	 * 仅 SnapshotBackend 实现；恢复后若不满意，可再次从历史恢复到该快照。
	 * GitBackend 不实现（git 模式暂不用）。可选，调用方需先判空。
	 */
	snapshotCurrent?(path: string): Promise<void>;

	/** 忽略某次变更（仅 SnapshotBackend 有效；GitBackend 可不实现）。 */
	ignoreVersion?(ref: string, path: string): Promise<void>;

	/** 提交工作区变更到 git（仅 GitBackend 桌面端；SnapshotBackend 可不实现）。 */
	commit?(message: string): Promise<void>;

	/** 未提交（WORKING）变更文件数，用于「待提交」徽章；无则 0。 */
	getWorkingCount?(): Promise<number>;

	/** 未提交文件预览（供发布流六·五展示暂存清单）；无则空数组。 */
	getWorkingFiles?(): Promise<FileChange[]>;

	/** 将工作区变更推送到远端（仅 GitBackend；SnapshotBackend 可不实现）。 */
	push?(): Promise<void>;

	/** 时间旅行：取某日期（YYYY-MM-DD）结束时整个 vault 的文件状态。 */
	getVaultStateAt?(date: string): Promise<VaultStateAtDate>;

	/** 扫描超过阈值天数未变动的笔记。 */
	getStaleNotes?(thresholdDays: number): Promise<StaleResult>;

	/**
	 * 书架视图专用：返回全部被插件追踪的文件条目（含已删除）。
	 * 仅 SnapshotBackend 实现（基于本地索引）；GitBackend 不实现，调用方需判空降级。
	 */
	getAllEntries?(): Promise<import("./backends/snapshot-index").IndexFileEntry[]>;

	/** 写作打卡统计（连续/最长写作天数）。 */
	getStreak?(): Promise<StreakInfo>;

	/**
	 * 局部关系·共变索引：一次扫描近 N 个月的 git log，给出 commit → 同批变更路径。
	 * 仅 GitBackend 实现；SnapshotBackend 无 commit 概念，不实现（调用方判空降级）。
	 */
	getCochangeIndex?(opts?: {
		months?: number;
		maxFilesPerCommit?: number;
		minShared?: number;
	}): Promise<import("./core/doc-neighborhood-build").CochangeIndex | null>;
}
