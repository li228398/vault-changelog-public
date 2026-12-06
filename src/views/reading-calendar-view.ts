// 读书日历视图（在读书架时间线）：左侧栏 ItemView。
// 以「阅读状态」体系笔记为数据源（不碰 git 后端），上半部月历（底部进度填充 + 逾期红框 + 右下角数量），
// 下半部选中日期的当日添加时间轴（按 HH:mm 降序），底部「只显示逾期」跨日筛选器。
//
// 视觉遵循清新柔和基调：低饱和地层色板（--vc-moss 绿 / --vc-clay 红土 / --vc-sediment 沉积黄），
// 圆角、轻投影、纤细时间线。所有关键视觉以 JS 内联兜底（memory R10 铁律），styles.css 仅补充。

import { ItemView, WorkspaceLeaf, setIcon, TFile, Notice, Menu } from "obsidian";
import type VaultChangelog from "../main";
import {
	getReadingStatus,
	setReadingStatus,
	getReadingDates,
	getAddedAt,
	getNoteWordCount,
	isOverdue,
	READING_ADDED_FIELD,
	READING_PLAN_FIELD,
	READING_PRIORITY_FIELD,
} from "../reading-status";
import { buildCard } from "../ui/components";
import { buildHeaderCard, type ViewHeaderButtonSpec } from "../ui/header-card";
import { formatWordCount } from "../utils/format";
import { getReadingSessionService, fmtDuration, type NoteReadingStats } from "../core/reading-session";
import {
	READING_LOG_FIELD,
	MIN_LOG_SECS,
	DEFAULT_TIMER_IDLE_MS,
	DEFAULT_TIMER_MAX_MS,
	newTimerState,
	elapsedSecs,
	formatClock,
	formatEntryDuration,
	formatEntryDate,
	startTimer,
	pauseTimer,
	resumeTimer,
	noteActivity,
	stopTimer,
	autoPauseCheck,
	parseReadingLog,
	appendReadingLog,
	type ReadingTimerState,
} from "../core/reading-log";
import { swallow } from '../core/swallow'

// 视图类型常量（本地字面量，避免从 registry-constants 引入「dashboard→settings」重型循环依赖；
// 否则在 jest/某些加载顺序下会触发 settings.ts 基类未定义，使整模块崩溃、视图空白）。
const BOOKSHELF_VIEW_TYPE = "vault-changelog-bookshelf";

export const READING_CALENDAR_VIEW_TYPE = "vault-changelog-reading-calendar";

// 周日起始的星期横轴（与顶部「日 一 二 三 四 五 六」标题一致）。
const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];

/** 合法 YYYY-MM-DD（锚点日期校验用）。 */
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

type Filter = "all" | "reading" | "overdue" | "done";

/**
 * 月历的**日期锚点**（2026-09-24 新增）。
 *
 * 原先一张月历上挤了三套互不相关的日期：借阅日（添加时间/开始日期）、
 * 完成日（已读日期，作为无添加时间笔记的兜底）、到期日（计划日期，只以"逾期红框"间接出现），
 * 于是同一个格子会出现「添加 2 本 · 完成 1 本 · 1 本逾期」这种三源混合的提示，
 * 用户说不清这张日历到底在讲哪件事。现在由用户显式切换口径，每种视角都是干净的。
 */
type Anchor = "added" | "done" | "plan";

interface CalItem {
	file: TFile;
	status: "未读" | "在读" | "已读";
	addedAt: string; // YYYY-MM-DD HH:mm（含兜底）
	dateKey: string; // YYYY-MM-DD
	timeKey: string; // HH:mm
	plan?: string;
	done?: string; // 已读日期 YYYY-MM-DD
	words: number; // 字数估算
	progress: number; // 0–100
	hasTime: boolean; // 添加时间是否含真实时分（旧笔记只有「开始日期」→ false，时间胶囊显示 —）
	viaDone: boolean; // 是否以「已读日期」兜底进入（直接标已读、无添加时间 / 开始日期）
	overdue: boolean;
	priority?: string;
}

/** 解析 YYYY-MM-DD HH:mm → {date, time}，失败返回 null。 */
function parseAdded(s: string): { date: string; time: string } | null {
	const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})$/.exec(s);
	if (!m) return null;
	return { date: m[1], time: m[2] };
}

function pad2(n: number): string {
	return n < 10 ? "0" + n : String(n);
}

// 字数紧凑格式已收敛到 src/utils/format.ts（formatWordCount），与书卡同口径。

function todayDateKey(): string {
	const d = new Date();
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function nowHM(): string {
	const d = new Date();
	return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 按「日期+时分」降序排序（最新在最上）。纯函数，便于测试。 */
export function sortByTimeDesc(items: CalItem[]): CalItem[] {
	return items.slice().sort((a, b) =>
		a.dateKey + a.timeKey < b.dateKey + b.timeKey ? 1 : -1,
	);
}

/** 跨日逾期列表：按逾期天数降序（最久未还的排最前）。纯函数，便于测试。 */
export function sortOverdueDesc(items: CalItem[], daysFromToday: (d: string) => number): CalItem[] {
	return items.slice().sort((a, b) => daysFromToday(b.plan ?? "") - daysFromToday(a.plan ?? ""));
}

/**
 * 归集某天单元格的展示元数据（是否有书、逾期数）。纯函数，便于测试。
 *
 * 注意：这里**不再**计算平均阅读进度 —— 月历格子的填充口径是
 * 「完成度 = 已读 / (在读 + 已读)」（2026-09-10 拍板），阅读进度只用于下方时间轴的文档条。
 * 曾经的 `avgProgress` 从未被任何渲染消费（只有测试断言它），属死代码，已移除。
 */
export function aggregateDay(items: CalItem[]): { hasItems: boolean; overdue: number } {
	if (items.length === 0) return { hasItems: false, overdue: 0 };
	return { hasItems: true, overdue: items.filter((it) => it.overdue).length };
}

/**
 * 把完成度归到填充高度档位（百分数）。
 *
 * 规则由用户 2026-09-24 亲自指定：「向下取整，不超过 60% 就填充 50%，不超过 70% 就填充 60%」。
 * 即先按 10 一档向上靠、再**整体压低一档**，宁少勿多——与既有教训同向（`ceil` 会系统性虚高，
 * 填充看起来比实际乐观；四舍五入则让 50% 显示成 60%）。
 *
 * 实测映射：≤0→0；0<pct≤60→50；61–70→60；71–80→70；81–90→80；91–99→90；pct≥100→100。
 * 两个端点是有意为之：
 *  - 「全部读完」必须满格，否则 100% 显示成 90% 会像统计出错；
 *  - 下半程（≤60%）统一 50%：半途而废的日子给半格即可，细碎档位只会制造噪声。
 */
function snapReadingLevel(pct: number): number {
	if (pct <= 0) return 0;
	if (pct >= 100) return 100;
	// ceil 到 10 档再降一档 ⇔ 「不超过（档位+10）% 就填该档位」
	return Math.min(90, Math.max(50, Math.ceil(pct / 10) * 10 - 10));
}

export class ReadingCalendarView extends ItemView {
	private plugin: VaultChangelog;
	private year: number;
	private month: number; // 1–12
	private selectedDate: string; // YYYY-MM-DD
	private filter: Filter = "all";
	private root!: HTMLElement;
	private items: CalItem[] = [];
	private closed = false; // 视图关闭标志：防 onClose 后异步渲染写入已卸载 DOM
	private loadError: string | null = null; // 加载/渲染异常信息（用于空态错误卡，避免整视图静默空白）
	private calendarCollapsed = false; // 月历是否收起（折叠＝只显示「本周」一行，把高度让给时间线）
	/** 日历是否「完全隐藏」（三态之三：展开 → 本周 → 完全隐藏，把整块高度让给时间线）。 */
	private calendarHidden = false;
	/** 阅读会话统计（来自 reading-session；用于「阅读概况」卡）。 */
	private sessionStats: Record<string, NoteReadingStats> = {};
	/** 显式阅读计时器状态（DOM 重建不丢，见 core/reading-log.ts）。 */
	private readTimer: ReadingTimerState = newTimerState();
	/** 计时器 UI 时钟元素的实时刷新句柄（每秒 tick，避免整视图重绘）。 */
	private readTimerTicker: number | null = null;
	/** 计时卡是否收起（默认展开以露出大按钮；状态落盘重开保持）。 */
	private readTimerCollapsed = false;
	/** 当前激活的 Markdown 文档（计时卡「当前文档」明细跟随它）。 */
	private currentDocPath = "";
	/** 「读书日历」头卡是否收起：收起后只留一行「N月 · 本月完成/在读/逾期」，把高度让给时间线。 */
	private headerCollapsed = false;
	/**
	 * 时间线头部（范围切换 单日/本周 + 完成度/阅读进度/总字数 三枚统计胶囊）是否收起。
	 *
	 * 2026-10-29 · BH-19：用户反馈「时间线头部占据的空间很大，导致底下时间轴区域很小」，
	 * 而「精简」按钮本来就能收起这三行 —— 只是默认展开，所以每次进来都是大头。
	 * 默认改为收起（只留标题行 + 列表），点「精简」再展开。用户手动切换过的值仍以落盘为准。
	 */
	private statsCollapsed = true;
	/** 时间线范围：false=单日（默认，只看选中日）/ true=整周（选中日所在周日→周六，按天分组）。 */
	private weekScope = false;
	/** 月历按哪套日期排布：借阅日 / 完成日 / 到期日。 */
	private anchor: Anchor = "added";
	/** 首次加载是否已完成「聚焦到最近有记录的一天」（只做一次，之后不覆盖用户手动选的日期）。 */
	private didInitialFocus = false;

	constructor(leaf: WorkspaceLeaf, plugin: VaultChangelog) {
		super(leaf);
		this.plugin = plugin;
		const now = new Date();
		this.year = now.getFullYear();
		this.month = now.getMonth() + 1;
		this.selectedDate = todayDateKey();
		this.containerEl.addClass("vc-reading-calendar");
	}

	getViewType(): string {
		return READING_CALENDAR_VIEW_TYPE;
	}
	getDisplayText(): string {
		return "读书日历";
	}
	getIcon(): string {
		return "book-clock";
	}

	async onOpen(): Promise<void> {
		this.closed = false;
		this.loadError = null;
		// 折叠状态落盘：重开视图保持用户选择（与未完成笔记 / 暂存区同构）
		const rc = (this.plugin as unknown as {
			settings?: { readingCalendar?: Record<string, boolean> };
		})?.settings?.readingCalendar;
		if (rc) {
			this.headerCollapsed = rc.headerCollapsed === true;
			this.calendarCollapsed = rc.calendarCollapsed === true;
			this.calendarHidden = rc.calendarHidden === true;
			this.statsCollapsed = rc.statsCollapsed === true;
			this.readTimerCollapsed = rc.readTimerCollapsed === true;
		}
		// 阅读状态/属性变更后自动重载（属性模态框、批量属性、书架借阅都会触发该事件）
		this.registerEvent(
			this.app.workspace.on("vc:note-props-changed" as any, () => void this.reload()),
		);
		// 当前文档跟随激活的 Markdown 文件（计时卡「当前文档」明细区用）。
		this.currentDocPath = this.app.workspace.getActiveFile()?.path ?? "";
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", () => {
				this.currentDocPath = this.app.workspace.getActiveFile()?.path ?? "";
				this.refreshReadTimerBody();
			}),
		);
		this.registerEvent(
			this.app.workspace.on("file-open", (file) => {
				this.currentDocPath = file?.path ?? this.currentDocPath;
				this.refreshReadTimerBody();
			}),
		);
		// 实时会话时钟：每秒只更新时钟文本 + 防呆检查，不整视图重绘（避免滚动跳顶）。
		this.readTimerTicker = window.setInterval(() => this.tickReadTimer(), 1000);
		// 空闲检测：用户在主编辑器阅读时的输入即刷新锚点（只读时间戳，极轻量）。
		const bump = () => {
			if (this.readTimer.status === "running") this.readTimer.lastActivityMs = Date.now();
		};
		this.registerDomEvent(document, "keydown", bump);
		this.registerDomEvent(document, "mousemove", bump);
		this.registerDomEvent(document, "scroll", bump, true);
		this.registerDomEvent(document, "touchstart", bump);
		this.registerDomEvent(document, "visibilitychange", () => {
			// 睡眠 / 切走标签页：立即自动暂停，空闲段不计入（防忘暂停产生异常时长）。
			if (document.hidden && this.readTimer.status === "running") {
				this.readTimer = pauseTimer(this.readTimer, Date.now(), true);
				new Notice("窗口已隐藏 / 切走，阅读计时已自动暂停（空闲时间不计入）");
				this.refreshReadTimerBody();
			}
		});
		await this.reload();
	}

	/**
	 * 把三处折叠状态写回设置，重开视图保持。
	 * 注意：这里**不 import settings.ts 的类型**（避免 dashboard→settings 循环依赖导致视图空白，
	 * 见文件顶部注释），改用结构化内联类型；任何异常都静默，绝不影响交互。
	 */
	private persistCollapse(): void {
		try {
			const holder = this.plugin as unknown as {
				settings?: { readingCalendar?: Record<string, boolean> };
				saveSettings?: () => Promise<void> | void;
			};
			if (!holder?.settings) return;
			holder.settings.readingCalendar = {
				headerCollapsed: this.headerCollapsed,
				calendarCollapsed: this.calendarCollapsed,
				calendarHidden: this.calendarHidden,
				statsCollapsed: this.statsCollapsed,
				readTimerCollapsed: this.readTimerCollapsed,
			};
			void holder.saveSettings?.();
		} catch (e) {
		  /* 储值不可用不影响交互 */
		  swallow('views/reading-calendar-view:silent', e)
		}
	}

	/** 重新加载数据并重绘（属性/状态变更后调用）。绝不静默空白：失败转错误卡。 */
	private async reload(): Promise<void> {
		if (this.closed) return;
		this.loadError = null;
		try {
			await this.loadAll();
		} catch (e) {
			// 加载失败绝不静默空白：记录错误并继续渲染错误卡
			this.loadError = e instanceof Error ? e.message : String(e);
			// eslint-disable-next-line no-console
			console.error("[读书日历] 加载失败：", e);
		}
		// 阅读会话统计（阅读概况卡用）：失败静默降级为空，不影响主流程
		try {
			this.sessionStats = (await getReadingSessionService()?.getAllNoteStats()) ?? {};
		} catch {
			this.sessionStats = {};
		}
		// B：首次加载把选中日落到「最近有记录的一天」（今天没记录时），避免打开就是空态。
		// 只在首次做一次，之后的刷新不会覆盖用户手动选的日期。
		if (!this.didInitialFocus) {
			this.didInitialFocus = true;
			this.gotoDate(this.pickFocusDate());
		}
		this.doRender();
	}
	async onClose(): Promise<void> {
		this.closed = true;
		// 停掉实时时钟；若会话进行中，把已读时长结算进内存（不写明细，避免关视图就落盘）。
		if (this.readTimerTicker !== null) {
			window.clearInterval(this.readTimerTicker);
			this.readTimerTicker = null;
		}
		if (this.readTimer.status === "running") {
			this.readTimer = pauseTimer(this.readTimer, Date.now(), false);
		}
	}

	/** 供外部跳转到指定笔记所在日期并选中。 */
	public focusDate(dateKey: string): void {
		const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
		if (!m) return;
		this.year = Number(m[1]);
		this.month = Number(m[2]);
		this.selectedDate = dateKey;
		this.doRender();
	}

	/** 把年月/选中日一起挪到某天（**不触发渲染**，供调用方在批量改完后统一 doRender）。 */
	private gotoDate(dateKey: string): void {
		const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
		if (!m) return;
		this.year = Number(m[1]);
		this.month = Number(m[2]);
		this.selectedDate = dateKey;
	}

	/**
	 * 某条目在**当前锚点**下应落在哪一天；不适用的条目返回 null（不进月历）。
	 * 纯函数式（只依赖 this.anchor 与入参），便于单测。
	 */
	private anchorDateOf(it: CalItem): string | null {
		if (this.anchor === "done") {
			return it.done && DATE_RE.test(it.done) ? it.done : null;
		}
		if (this.anchor === "plan") {
			return it.plan && DATE_RE.test(it.plan) ? it.plan : null;
		}
		return it.dateKey; // added：添加时间 / 开始日期（含已读日期兜底）
	}

	/**
	 * 按当前锚点预建「日期 → 条目」索引（性能）：
	 * 原先每个格子都 `this.items.filter(...)` 一遍全库 → 月历 31 格 × N 条 = O(31N)。
	 */
	private buildAnchorIndex(): Map<string, CalItem[]> {
		const idx = new Map<string, CalItem[]>();
		for (const it of this.items) {
			const k = this.anchorDateOf(it);
			if (!k) continue;
			const arr = idx.get(k);
			if (arr) arr.push(it);
			else idx.set(k, [it]);
		}
		return idx;
	}

	/** 最近一个有记录的日期（按当前锚点）；全空返回 null。 */
	private latestAnchorDate(): string | null {
		let best: string | null = null;
		for (const it of this.items) {
			const k = this.anchorDateOf(it);
			if (k && (!best || k > best)) best = k;
		}
		return best;
	}

	/**
	 * 该把选中日放在哪：今天有记录就用今天，否则落到**最近有记录的一天**。
	 * 解决「打开侧边栏就是空的」——原先 selectedDate 写死今天，今天没记录必然空态。
	 */
	private pickFocusDate(): string {
		const today = todayDateKey();
		if ((this.buildAnchorIndex().get(today)?.length ?? 0) > 0) return today;
		return this.latestAnchorDate() ?? today;
	}

	/** 月历格子的悬浮提示：文案随锚点变，避免"添加/完成/逾期"三源混说。 */
	private cellTitleParts(dayItems: CalItem[]): string[] {
		const parts: string[] = [];
		const overdueCount = dayItems.filter((it) => it.overdue).length;
		// D：格子填充是「完成度」，与时间轴文档条的「阅读进度」是两套百分比 —— 显式写出名称
		const cDone = dayItems.filter((it) => it.status === "已读").length;
		const cTotal =
			cDone + dayItems.filter((it) => it.status === "在读").length;
		if (cTotal > 0) parts.push(`完成度 ${Math.round((cDone / cTotal) * 100)}%`);
		if (this.anchor === "done") {
			parts.push(`完成 ${dayItems.length} 本`);
		} else if (this.anchor === "plan") {
			parts.push(`到期 ${dayItems.length} 本`);
			if (overdueCount > 0) parts.push(`${overdueCount} 本逾期`);
		} else {
			// 区分「添加」与「以已读日期兜底进入（完成）」两类来源，避免计数语义混淆
			const doneViaCount = dayItems.filter((it) => it.viaDone).length;
			const addedCount = dayItems.length - doneViaCount;
			if (addedCount > 0) parts.push(`添加 ${addedCount} 本`);
			if (doneViaCount > 0) parts.push(`完成 ${doneViaCount} 本`);
			if (overdueCount > 0) parts.push(`${overdueCount} 本逾期`);
		}
		return parts;
	}

	/** 从正文文本提取「阅读到」标记行的进度百分比（10 步进，取最远标记行）；无标记返回 -1。
	 *  直接解析标记行已落地的 `（30%）` 数字，不做行号/总行数重算，零额外计算。 */
	private progressFromMark(text: string): number {
		let bestLine = -1;
		let bestPct = -1;
		const re = /📖\s*阅读到[:：]\s*(\d+)\s*[（(]\s*(\d+)%\s*[）)]/g;
		let m: RegExpExecArray | null;
		while ((m = re.exec(text)) !== null) {
			const line = parseInt(m[1], 10);
			const pct = parseInt(m[2], 10);
			if (line > bestLine) {
				bestLine = line;
				bestPct = pct;
			}
		}
		return bestPct;
	}

	/** 遍历全库，构建 CalItem 列表（带内存缓存，避免每次滚动重算）。 */
	private async loadAll(): Promise<void> {
		const files = this.app.vault.getMarkdownFiles();
		const out: CalItem[] = [];
		for (const file of files) {
			const status = getReadingStatus(this.app, file);
			if (status === "未读") continue; // 仅展示在读书架（在读/已读）
			const cache = this.app.metadataCache.getFileCache(file);
			const fm = (cache?.frontmatter ?? {}) as Record<string, unknown>;
			const addedAt = getAddedAt(fm);
			const parsed = parseAdded(addedAt);
			const dates = getReadingDates(fm);
			// 是否含真实时分：「添加时间」是后加的字段，旧笔记只有「开始日期」（仅日期），
			// getAddedAt 会回退成「开始日期 00:00」——这个 00:00 是伪造的，需标记以区别于真午夜。
			const rawAdded = fm[READING_ADDED_FIELD];
			const hasTime =
				typeof rawAdded === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(rawAdded.trim());
			let viaDone = false;
			let dateKey = "";
			let timeKey = "";
			let addedAtStr = "";
			if (parsed) {
				dateKey = parsed.date;
				timeKey = parsed.time;
				addedAtStr = addedAt;
			} else if (
				status === "已读" &&
				typeof dates.done === "string" &&
				/^\d{4}-\d{2}-\d{2}$/.test(dates.done)
			) {
				// 直接标已读、未经过借阅：无「添加时间」也无「开始日期」，原本会被跳过、
				// 从而完全不出现在读书日历里。这里用「已读日期」兜底进入，让「X 日完成了哪本书」
				// 这类分布能在本视图看到（修掉不进日历的缺陷）。hasTime=false → 时间胶囊显示「完成」。
				viaDone = true;
				dateKey = dates.done;
				timeKey = "00:00";
				addedAtStr = `${dates.done} 00:00`;
			} else {
				continue; // 在读但无添加时间 / 开始日期 → 不进日历
			}
			// 进度优先读正文「阅读到」标记行（10 步进、零计算），回退 YAML 字段。
			let progress = -1;
			try {
				const text = await this.app.vault.cachedRead(file);
				progress = this.progressFromMark(text);
			} catch {
				progress = -1;
			}
			if (progress < 0) {
				const progRaw = fm["阅读进度"];
				if (typeof progRaw === "number") progress = Math.max(0, Math.min(100, progRaw));
				else if (typeof progRaw === "string" && /^\d+(\.?\d*)%?$/.test(progRaw.trim())) {
					progress = Math.max(0, Math.min(100, parseFloat(progRaw)));
				} else {
					progress = 0;
				}
			}
			const overdue = status === "在读" && isOverdue(dates.plan);
			out.push({
				file,
				status,
				hasTime,
				viaDone,
				addedAt: addedAtStr,
				dateKey,
				timeKey,
				plan: dates.plan,
				done: dates.done,
				words: getNoteWordCount(this.app, file),
				progress,
				overdue,
				priority:
					fm[READING_PRIORITY_FIELD] === "优先" || fm[READING_PRIORITY_FIELD] === "普通"
						? (fm[READING_PRIORITY_FIELD] as string)
						: undefined,
			});
		}
		this.items = out;
	}

	private async doRender(): Promise<void> {
		if (this.closed) return; // 视图已关闭，放弃渲染，避免写入已卸载 DOM
		const root = this.contentEl;
		root.empty();
		root.addClass("vc-rc-root");
		root.style.setProperty("height", "100%", "important");
		root.style.setProperty("display", "flex");
		root.style.setProperty("flex-direction", "column");
		root.style.setProperty("gap", "6px");
		root.style.setProperty("padding", "8px 10px 10px");
		root.style.setProperty("overflow-y", "auto");
		root.style.setProperty("min-height", "0", "important");

		if (this.loadError) {
			this.renderErrorCard(root, this.loadError);
			return;
		}
		const headerBody = this.renderHeader(root);
		if (this.items.length === 0 && !this.loadError) this.renderEmptyGuide(root);
		// 阅读概况合并进「读书日历」头卡同一张卡里（2026-10-29 · BH-19）
		// 极简模式（headerCollapsed）连同概况一起收起 —— 用户 2026-10-29 原话：
		// 「希望上边的头部区域可以直接收起到极简，只保留 10月·完成·在读·逾期 和显示日历，
		//   把阅读概况也收起」。摘要行在收起时本就带月份，信息不缺。
		if (!this.headerCollapsed) this.renderReadingOverview(headerBody);
		this.renderReadTimerCard(root);
		this.renderCalendar(root);
		this.renderTimeline(root);
	}

	/** 加载/渲染异常时显示错误卡，而非整视图静默空白。 */
	private renderErrorCard(root: HTMLElement, msg: string): void {
		const card = buildCard({ icon: "alert-triangle", title: "读书日历加载失败", content: document.createElement("div") });
		const body = card.querySelector(".vc-card-body") as HTMLElement;
		body.empty();
		body.style.setProperty("padding", "12px 14px", "important");
		const p = body.createDiv();
		p.setText("渲染时发生错误，已拦截以免整视图空白。错误信息：" + msg);
		p.style.setProperty("font-size", "12px", "important");
		p.style.setProperty("color", "color-mix(in srgb, var(--vc-clay) 85%, #000)", "important");
		p.style.setProperty("line-height", "1.6", "important");
		p.style.setProperty("margin-bottom", "8px");
		const hint = body.createDiv();
		hint.setText("可在命令面板执行「更好的仓库：打开错误与运行日志」查看完整堆栈。");
		hint.style.setProperty("font-size", "11px", "important");
		hint.style.setProperty("color", "var(--text-muted)", "important");
		root.appendChild(card);
	}

	/** 库里没有任何「在读/已读 + 添加时间」笔记时的引导卡，解释数据来源并一键跳书架。 */
	private renderEmptyGuide(root: HTMLElement): void {
		const card = buildCard({ icon: "info", title: "还没有可显示的读书记录", content: document.createElement("div") });
		const body = card.querySelector(".vc-card-body") as HTMLElement;
		body.empty();
		body.style.setProperty("padding", "12px 14px", "important");
		const p = body.createDiv();
		p.setText(
			"读书日历按「添加时间 / 已读日期」展示处于「在读 / 已读」的笔记时间轴。当前库还没有符合条件的笔记——" +
				"请在「仓库书架」中对笔记执行「借阅 / 标记在读 / 标记已读」。直接标记为已读的笔记会按完成日显示。",
		);
		p.style.setProperty("font-size", "12px", "important");
		p.style.setProperty("color", "var(--text-muted)", "important");
		p.style.setProperty("line-height", "1.6", "important");
		p.style.setProperty("margin-bottom", "10px", "important");
		const btn = body.createEl("button", { cls: "vc-rc-empty-btn", text: "打开仓库书架去借阅 / 标记" });
		btn.style.setProperty("font-size", "12px", "important");
		btn.style.setProperty("padding", "5px 12px", "important");
		btn.style.setProperty("border-radius", "var(--radius-s)", "important");
		btn.style.setProperty("border", "1px solid color-mix(in srgb, var(--vc-moss) 45%, transparent)", "important");
		btn.style.setProperty("background", "color-mix(in srgb, var(--vc-moss) 14%, transparent)", "important");
		btn.style.setProperty("color", "var(--vc-moss)", "important");
		btn.style.setProperty("cursor", "pointer", "important");
		btn.addEventListener("click", () => {
			void this.plugin.activateView(BOOKSHELF_VIEW_TYPE).catch(() => {});
		});
		root.appendChild(card);
	}

	/**
	 * 头部卡（2026-11-02 收敛到 buildHeaderCard，替掉此前的自研实现）。
	 *
	 * 以前这里是「.vc-card + 一个 ▾极简 按钮 + 二十多行内联样式」，与「未完成笔记」的 .vc-hcard
	 * 是同一件事的两套实现 —— 连踩的坑都一样（background 简写清掉 select 箭头、内联 !important
	 * 压死 hover）。现在统一走组件，样式只在 styles.css 里改一次。
	 *
	 * 分工：
	 *   卡头 = 图标 · 标题 · 「9月 · 完成/在读/逾期」· [显示日历]（仅日历被隐藏时）· 收起
	 *   body = 大月份 + 筛选循环 + 月份导航（.vc-rc-toprow）；阅读概况由 doRender 追加进来
	 * 收起 = 整块 body 收起。卡头那句摘要已带月份与三件套，正是用户 2026-10-29 要的
	 * 「只保留 10月·完成9·在读5·逾期5 和显示日历」。
	 *
	 * 返回 body（供 doRender 追加阅读概况）；没有 body 时退回卡根。
	 */
	private renderHeader(root: HTMLElement): HTMLElement {
		// 口径统一（用户 2026-10-11）：在读 / 已读 / 逾期 一律为全库总账
		const mDone = this.items.filter((it) => it.status === "已读").length;
		const mReading = this.items.filter((it) => it.status === "在读").length;
		const mOverdue = this.items.filter((it) => it.overdue).length;
		const hintText = `完成 ${mDone} · 在读 ${mReading} · 逾期 ${mOverdue}`;

		// 「距上次添加」只是流水账 → 进 tooltip（收起态不再显示它，信息仍不丢）
		const tips = ["口径：完成 / 在读 / 逾期 均为全库总账，不随浏览月份变化"];
		const last = this.lastAddedDateKey();
		if (last) {
			const days = this.daysFromToday(last);
			const txt =
				days <= 0 ? "今天添加" : days <= 30 ? `${days}天前添加` : `${Math.floor(days / 30)}月前添加`;
			tips.push(`距上次添加：${txt}`);
		}

		// 日历被用户主动隐藏（且头部是展开态）时，卡头留一个入口切回来。
		// 头部收起时不需要它 —— 点「展开」日历自然回来。
		const buttons: ViewHeaderButtonSpec[] = [];
		if (this.calendarHidden && !this.headerCollapsed) {
			buttons.push({
				icon: "calendar",
				label: "显示日历",
				title: "把月历放回来（回到「收起为本周」之前的形态）",
				onClick: () => {
					this.calendarHidden = false;
					this.calendarCollapsed = false;
					this.persistCollapse();
					this.doRender();
				},
			});
		}

		const card = buildHeaderCard(root, {
			cls: "vc-rc-headcard",
			icon: "book-clock",
			title: "读书日历",
			// 月份恒在摘要里：收起后它是唯一的上下文来源（旧实现只在收起时补前缀）
			summary: { text: `${this.month}月 · ${hintText}`, title: tips.join("\n") },
			buttons,
			collapsed: this.headerCollapsed,
			onToggleCollapsed: (collapsed: boolean) => {
				this.headerCollapsed = collapsed;
				this.persistCollapse();
				// 收起头卡 = 极简：日历一起收（用户 2026-11-02「省掉先收日历再隐藏这两步」）。
				// 不需要额外状态 —— 渲染时按 `calendarHidden || headerCollapsed` 派生即可，
				// 所以展开后日历会回到用户自己选的那一态（他不想要日历就仍藏着）。
				void this.doRender();
			},
			bodyCls: "vc-rc-bar",
			buildBody: (body: HTMLElement) => this.renderHeaderBody(body),
		});
		return card.body ?? card.el;
	}

	/** 头卡 body：大月份 + 筛选循环 + 月份导航（原来那一行 topRow）。 */
	private renderHeaderBody(bar: HTMLElement): void {
		bar.style.setProperty("display", "flex");
		bar.style.setProperty("flex-direction", "column");
		bar.style.setProperty("gap", "5px");
		bar.style.setProperty("padding", "4px 2px 6px");

		const topRow = bar.createDiv({ cls: "vc-rc-toprow" });
		topRow.style.setProperty("display", "flex");
		topRow.style.setProperty("align-items", "center");
		topRow.style.setProperty("justify-content", "space-between");
		topRow.style.setProperty("gap", "8px");
		// 极窄侧栏允许整体折行（优雅降级），正常宽度下仍是干净的一行
		topRow.style.setProperty("flex-wrap", "wrap");

		// 左侧：大月份数字 + 年月 + 距上次添加
		const left = topRow.createDiv({ cls: "vc-rc-title-left" });
		left.style.setProperty("display", "flex");
		left.style.setProperty("align-items", "baseline");
		left.style.setProperty("gap", "8px");

		const monthBig = left.createSpan({ cls: "vc-rc-month-big", text: String(this.month) });
		monthBig.style.setProperty("font-size", "32px", "important");
		monthBig.style.setProperty("font-weight", "700", "important");
		monthBig.style.setProperty("color", "var(--text-normal)", "important");
		monthBig.style.setProperty("line-height", "1", "important");
		monthBig.style.setProperty("font-variant-numeric", "tabular-nums", "important");

		const monthSmall = left.createSpan({ cls: "vc-rc-month-small", text: "月" });
		monthSmall.style.setProperty("font-size", "13px", "important");
		monthSmall.style.setProperty("color", "var(--text-muted)", "important");
		monthSmall.style.setProperty("font-weight", "500", "important");

		const year = left.createDiv({ cls: "vc-rc-year", text: String(this.year) });
		year.style.setProperty("font-size", "11px", "important");
		year.style.setProperty("color", "var(--text-faint)", "important");
		year.style.setProperty("font-weight", "500", "important");
		year.style.setProperty("font-variant-numeric", "tabular-nums", "important");
		year.style.setProperty("margin-left", "-4px");

		// 右侧：单个「筛选循环」按钮 + 月份导航（收成一行，不再折行）。
		// 用户反馈：4 个筛选芯片把顶部撑成三四行、留下大片无效空白 → 收敛成 1 个可点击切换的按钮。
		// 四个口径并不一致（全部=选中当天 / 在读·已完成=当月 / 逾期=全库跨月），
		// 这是有意设计，全部塞进 title 说明，不在 UI 上写明就会被当成统计出错。
		const right = topRow.createDiv({ cls: "vc-rc-actions" });
		right.style.setProperty("display", "flex");
		right.style.setProperty("align-items", "center");
		right.style.setProperty("gap", "4px");
		right.style.setProperty("flex-wrap", "nowrap", "important");
		right.style.setProperty("justify-content", "flex-end");

		// T5 S1 可见性：口径从 title 提到按钮上——手机上没有 hover，
		// 只看「在读 ⇄」无法知道这是全库还是当天。label 带范围，tip 保留完整解释。
		const filterDefs: { key: Filter; label: string; tip: string }[] = [
			{ key: "all", label: "全部 · 当天", tip: "选中当天（按当前锚点归集）的记录" },
			{ key: "reading", label: "在读 · 全库", tip: "全库处于「在读」的笔记（不按天切分，按年/月/日分组）" },
			{ key: "done", label: "已完成 · 全库", tip: "全库已读完的笔记（不按天切分，按年/月/日分组）" },
			{ key: "overdue", label: "逾期 · 全库", tip: "全库所有未还清的逾期笔记（跨月总账，不随浏览月份变化）" },
		];
		const curIdx = Math.max(0, filterDefs.findIndex((o) => o.key === this.filter));
		const curFilter = filterDefs[curIdx];
		const nextFilter = filterDefs[(curIdx + 1) % filterDefs.length];
		const cycle = right.createEl("button", { cls: "vc-rc-chip" });
		cycle.createSpan({ cls: "vc-rc-chip-label", text: curFilter.label });
		setIcon(cycle.createSpan({ cls: "vc-rc-chip-ico" }), "arrow-left-right");
		cycle.setAttribute(
			"title",
			`筛选：${curFilter.label} —— ${curFilter.tip}\n点击切换到「${nextFilter.label}」`,
		);
		// 选中态恒亮（当前筛选始终是"生效中"），与旧版一致用苔藓绿描边表达。
		cycle.style.setProperty("background", "color-mix(in srgb, var(--vc-moss) 18%, transparent)", "important");
		cycle.style.setProperty("color", "color-mix(in srgb, var(--vc-moss) 95%, #000)", "important");
		cycle.style.setProperty("border", "1px solid color-mix(in srgb, var(--vc-moss) 50%, transparent)", "important");
		cycle.style.setProperty("font-size", "11px", "important");
		cycle.style.setProperty("font-weight", "600", "important");
		cycle.style.setProperty("padding", "2px 8px");
		cycle.style.setProperty("border-radius", "999px", "important");
		cycle.style.setProperty("cursor", "pointer", "important");
		cycle.style.setProperty("line-height", "1.4", "important");
		cycle.style.setProperty("white-space", "nowrap", "important");
		cycle.addEventListener("click", () => {
			this.filter = nextFilter.key;
			this.doRender();
		});

		// 分隔
		const sep = right.createSpan({ cls: "vc-rc-sep", text: " " });
		sep.style.setProperty("width", "6px");

		// 月份导航：文字 chip（不依赖 lucide 图标，规避渲染失效问题）
		const makeNavBtn = (text: string, title: string, onClick: () => void) => {
			const b = right.createEl("button", { cls: "vc-rc-nav", text });
			b.setAttribute("aria-label", title);
			b.setAttribute("title", title);
			b.style.setProperty("display", "inline-flex");
			b.style.setProperty("align-items", "center");
			b.style.setProperty("justify-content", "center");
			b.style.setProperty("min-width", "44px");
			b.style.setProperty("height", "44px");
			b.style.setProperty("padding", "0 10px");
			// C1 移动端：去掉 font-size 的 !important，让 640px 媒体查询可放大到 13px
			b.style.setProperty("font-size", "13px");
			b.style.setProperty("font-weight", "600", "important");
			b.style.setProperty("line-height", "1", "important");
			b.style.setProperty("border-radius", "var(--radius-s)", "important");
			b.style.setProperty("border", "1px solid var(--background-modifier-border)", "important");
			b.style.setProperty("background", "var(--background-secondary)", "important");
			b.style.setProperty("color", "var(--text-muted)", "important");
			b.style.setProperty("cursor", "pointer", "important");
			b.style.setProperty("transition", "background-color .12s ease, color .12s ease, border-color .12s ease", "important");
			b.addEventListener("mouseenter", () => {
				b.style.setProperty("background", "var(--interactive-hover)", "important");
				b.style.setProperty("color", "var(--vc-moss)", "important");
				b.style.setProperty("border-color", "color-mix(in srgb, var(--vc-moss) 40%, transparent)", "important");
			});
			b.addEventListener("mouseleave", () => {
				b.style.setProperty("background", "var(--background-secondary)", "important");
				b.style.setProperty("color", "var(--text-muted)", "important");
				b.style.setProperty("border-color", "var(--background-modifier-border)", "important");
			});
			b.addEventListener("click", onClick);
		};
		makeNavBtn("‹", "上个月", () => this.shiftMonth(-1));
		makeNavBtn("今日", "返回今日", () => {
			const now = new Date();
			this.year = now.getFullYear();
			this.month = now.getMonth() + 1;
			this.selectedDate = todayDateKey();
			this.doRender();
		});
		makeNavBtn("›", "下个月", () => this.shiftMonth(1));
	}

	private iconBtn(parent: HTMLElement, icon: string, label: string, onClick: () => void): void {
		const b = parent.createEl("button", { cls: "vc-rc-ibtn" });
		b.setAttribute("aria-label", label);
		setIcon(b, icon);
		b.style.setProperty("display", "inline-flex");
		b.style.setProperty("align-items", "center");
		b.style.setProperty("justify-content", "center");
		b.style.setProperty("width", "26px");
		b.style.setProperty("height", "26px");
		b.style.setProperty("border-radius", "var(--radius-s)", "important");
		b.style.setProperty("border", "1px solid var(--background-modifier-border)", "important");
		b.style.setProperty("background", "var(--background-secondary)", "important");
		b.style.setProperty("color", "var(--text-muted)", "important");
		b.style.setProperty("cursor", "pointer", "important");
		b.style.setProperty("transition", "background-color .12s ease, color .12s ease, border-color .12s ease", "important");
		b.addEventListener("mouseenter", () => {
			b.style.setProperty("background", "var(--interactive-hover)", "important");
			b.style.setProperty("color", "var(--text-normal)", "important");
		});
		b.addEventListener("mouseleave", () => {
			b.style.setProperty("background", "var(--background-secondary)", "important");
			b.style.setProperty("color", "var(--text-muted)", "important");
		});
		b.addEventListener("click", onClick);
	}

	private shiftMonth(delta: number): void {
		this.month += delta;
		while (this.month < 1) {
			this.month += 12;
			this.year -= 1;
		}
		while (this.month > 12) {
			this.month -= 12;
			this.year += 1;
		}
		this.doRender();
	}

	/**
	 * 月历网格（图 2 风格）：扁平细线分隔 + 绿环包裹数字 + 小绿点标记添加日。
	 * 无卡片大投影、无圆角块；每个格子以右侧/底部 hairline 分隔，数字居中在进度环内。
	 */
	private renderCalendar(root: HTMLElement): void {
		// 日历不渲染的两种情形（2026-11-02 合并成一条派生判断）：
		//   ① 用户主动隐藏（`calendarHidden`，落盘）；
		//   ② 头卡收起 = 极简（`headerCollapsed`）—— 以前是三级操作（收头 → 收日历 → 藏日历），
		//      用户原话「收起是连带日历一起收起，可以省去日历收起再隐藏的操作吗」。
		// 用派生而不是写回字段：展开头卡后日历会回到用户自己选的那一态，不会被悄悄改掉。
		if (this.calendarHidden || this.headerCollapsed) return;
		// 日历卡内只剩**两态**（展开 ↔ 收起为本周）：「完全隐藏」交给头卡收起，
		// 避免同一个能力有两个入口（多余入口＝用户要记两套操作）。
		const toggle = document.createElement("button");
		toggle.className = "vc-rc-cal-toggle";
		toggle.setText(this.calendarCollapsed ? "▸ 展开全月" : "▾ 收起为本周");
		toggle.setAttribute(
			"title",
			this.calendarCollapsed
				? "把整月网格铺开"
				: "只留本周一行，把空间让给时间线（想全藏起来就收起上面的头部卡）",
		);
		toggle.style.setProperty("font-size", "11px");
		toggle.style.setProperty("padding", "2px 8px");
		toggle.style.setProperty("line-height", "1.4");
		toggle.style.setProperty("border-radius", "999px", "important");
		toggle.style.setProperty("border", "1px solid var(--background-modifier-border)", "important");
		toggle.style.setProperty("background", "var(--background-secondary)", "important");
		toggle.style.setProperty("color", "var(--text-muted)", "important");
		toggle.style.setProperty("cursor", "pointer", "important");
		toggle.addEventListener("click", () => {
			// 两态切换（原来的"第三态＝完全隐藏"已并入头卡收起）
			this.calendarCollapsed = !this.calendarCollapsed;
			this.persistCollapse();
			this.doRender();
		});
		const card = buildCard({
			icon: "calendar",
			title: "本月动态",
			content: document.createElement("div"),
			actions: [toggle],
		});
		const body = card.querySelector(".vc-card-body") as HTMLElement;
		body.empty();
		body.addClass("vc-rc-cal-card");
		body.style.setProperty("overflow", "hidden");
		card.style.setProperty("flex-shrink", "0", "important"); // 月历固定，不挤压时间线

		// A：日期锚点切换 —— 让「借阅日 / 完成日 / 到期日」三套日期各自成一张干净的月历
		const anchorRow = body.createDiv({ cls: "vc-rc-anchor-row" });
		anchorRow.style.setProperty("display", "flex", "important");
		anchorRow.style.setProperty("flex-wrap", "wrap", "important");
		anchorRow.style.setProperty("gap", "4px");
		anchorRow.style.setProperty("margin", "0 0 8px");
		const anchorDefs: [Anchor, string, string][] = [
			["added", "借阅日", "按「添加时间 / 开始日期」排布（无添加时间的已读笔记按已读日期兜底）"],
			["done", "完成日", "按「已读日期」排布：哪天读完了哪本"],
			["plan", "到期日", "按「计划完成日期」排布：哪天该还哪本"],
		];
		for (const [key, label, tip] of anchorDefs) {
			const b = anchorRow.createEl("button", { cls: "vc-rc-anchor", text: label });
			b.setAttribute("title", tip);
			const sel = this.anchor === key;
			// 选中态同时打一个 class：内联色值（color-mix）在 jsdom 下会被 CSSOM 拒收，
			// 只靠内联样式无法在测试里断言；class 也让后续 CSS 更好挂。
			b.classList.toggle("is-active", sel);
			b.style.setProperty("font-size", "11px", "important");
			b.style.setProperty("padding", "2px 9px");
			b.style.setProperty("line-height", "1.4");
			b.style.setProperty("border-radius", "999px", "important");
			b.style.setProperty("cursor", "pointer", "important");
			if (sel) {
				b.style.setProperty("background", "color-mix(in srgb, var(--vc-moss) 18%, transparent)", "important");
				b.style.setProperty("color", "color-mix(in srgb, var(--vc-moss) 95%, #000)", "important");
				b.style.setProperty("border", "1px solid color-mix(in srgb, var(--vc-moss) 50%, transparent)", "important");
			} else {
				b.style.setProperty("background", "transparent", "important");
				b.style.setProperty("border", "1px solid var(--background-modifier-border)", "important");
				b.style.setProperty("color", "var(--text-muted)", "important");
			}
			b.addEventListener("click", () => {
				if (this.anchor === key) return;
				this.anchor = key;
				// 切换口径后，若当前选中日在新口径下没有记录，自动落到最近有记录的一天
				if ((this.buildAnchorIndex().get(this.selectedDate)?.length ?? 0) === 0) {
					this.gotoDate(this.pickFocusDate());
				}
				this.doRender();
			});
		}
		// 收起态：连筛选 chips 一起隐藏，把高度让给时间线（用户 2026-09-30）
		if (this.calendarCollapsed) anchorRow.style.setProperty("display", "none", "important");

		// 网格必须挂进卡片 body（.vc-rc-cal-card）：body 带内边距，可让第 7 列不贴卡片
		// 圆角被 overflow:hidden 裁切；同时让移动端 @media 的 .vc-rc-cal-card{min-width:0} 真正生效。
		const grid = body.createDiv({ cls: "vc-rc-grid" });
		grid.style.setProperty("display", "grid");
		// 必须用 minmax(0,1fr)：1fr 等价 minmax(auto,1fr)，其 auto 下限会被单元格内容
		// （数字盘 + 角标）撑住，轨道无法收缩到视口宽 → 7 列月历横向溢出。
		grid.style.setProperty("grid-template-columns", "repeat(7, minmax(0, 1fr))");
		grid.style.setProperty("width", "100%");
		grid.style.setProperty("box-sizing", "border-box");

		for (const w of WEEKDAYS) {
			const wd = grid.createDiv({ cls: "vc-rc-wd", text: w });
			wd.style.setProperty("text-align", "center", "important");
			wd.style.setProperty("font-size", "11px", "important");
			wd.style.setProperty("font-weight", "600", "important");
			wd.style.setProperty("color", "var(--text-muted)", "important");
			wd.style.setProperty("padding", "5px 0");
			wd.style.setProperty("border-bottom", "1px solid var(--background-modifier-border)", "important");
			// 收起态：隐藏星期表头，进一步压缩（用户 2026-09-30）
			if (this.calendarCollapsed) wd.style.setProperty("display", "none", "important");
		}

		const first = new Date(this.year, this.month - 1, 1);
		const offset = first.getDay(); // 周日为起点（与顶部「日 一 二 三 四 五 六」对齐）
		const daysInMonth = new Date(this.year, this.month, 0).getDate();

		const monthKey = `${this.year}-${pad2(this.month)}`;
		// 预建「锚点日 → 条目」索引：避免每个格子都 filter 一遍全库（31 × N）
		const byDate = this.buildAnchorIndex();

		if (this.calendarCollapsed) {
			// 折叠态只渲染一行，但必须是**完整的一周**（周日→周六，共 7 格）。
			// 旧实现把区间夹到当月边界：月末那周只剩 27/28/29/30 四格、右侧三格是隐藏空位，
			// 看上去像残缺网格（用户 2026-09-28 反馈「日期格子怪异」）。跨月的日子照常显示，
			// 只是淡化（is-outside）——读起来才是真正的一整周。
			// 锚点：当月含「今天」时取今天所在那一周，否则取 1 号所在那一周。
			const now = new Date();
			const isCurMonth = this.year === now.getFullYear() && this.month === now.getMonth() + 1;
			const anchorDay = isCurMonth ? now.getDate() : 1;
			const weekFirst = anchorDay - ((offset + anchorDay - 1) % 7); // 本周周日对应的「日」序号（可能 ≤0）
			// 以「当月某日」为基准偏移出这一周 7 天的真实日期（可落到上月 / 下月）
			const base = new Date(this.year, this.month - 1, weekFirst);
			for (let i = 0; i < 7; i++) {
				const dt = new Date(base.getFullYear(), base.getMonth(), base.getDate() + i);
				const inMonth =
					dt.getFullYear() === this.year && dt.getMonth() + 1 === this.month;
				if (inMonth) {
					const dayKey = `${monthKey}-${pad2(dt.getDate())}`;
					this.renderCell(grid, dt.getDate(), dayKey, byDate.get(dayKey) ?? []);
				} else {
					this.renderOutsideCell(grid, dt.getDate());
				}
			}
		} else {
			// 展开态 = 整月：首尾都用**带格线的占位格**补满，让网格是一个完整矩形。
			// 旧实现占位格用 visibility:hidden（无格线）→ 首行左侧 / 末行右侧出现一大块
			// 完全没有网格线的纯灰区域，看起来像「很宽的灰色分隔 / 很大的外框」（用户 2026-09-28 反馈）。
			for (let i = 0; i < offset; i++) this.renderEmptyCell(grid);
			for (let d = 1; d <= daysInMonth; d++) {
				const dayKey = `${monthKey}-${pad2(d)}`;
				this.renderCell(grid, d, dayKey, byDate.get(dayKey) ?? []);
			}
			const used = offset + daysInMonth;
			const pad = (7 - (used % 7)) % 7;
			for (let i = 0; i < pad; i++) this.renderEmptyCell(grid);
		}
		root.appendChild(card);
	}

	/** 折叠态里跨月的日子：显示日期数字但淡化、不可点（读起来是完整一周，又不误当作本月）。 */
	private renderOutsideCell(grid: HTMLElement, day: number): void {
		const cell = grid.createDiv({ cls: "vc-rc-cell is-outside" });
		cell.style.setProperty("aspect-ratio", "1 / 1");
		cell.style.setProperty("min-height", "48px");
		cell.style.setProperty("display", "flex", "important");
		cell.style.setProperty("align-items", "center", "important");
		cell.style.setProperty("justify-content", "center", "important");
		cell.style.setProperty("border-radius", "0", "important");
		cell.style.setProperty("opacity", "0.35", "important");
		cell.style.setProperty(
			"box-shadow",
			"inset -1px 0 0 0 var(--background-modifier-border), inset 0 -1px 0 0 var(--background-modifier-border)",
			"important",
		);
		const num = cell.createDiv({ cls: "vc-rc-num", text: String(day) });
		num.style.setProperty("font-size", "12px");
		num.style.setProperty("color", "var(--text-faint)");
	}

	/**
	 * 网格占位格（首 / 尾补满 7 列）：**保留格线**让网格是完整矩形，但不显示数字、不可点。
	 * 关键是必须画出 hairline —— 否则首尾会出现没有网格线的大块灰区，像"残缺的外框"。
	 */
	private renderEmptyCell(grid: HTMLElement): void {
		const cell = grid.createDiv({ cls: "vc-rc-cell is-empty" });
		cell.style.setProperty("aspect-ratio", "1 / 1");
		cell.style.setProperty("min-height", "48px");
		cell.style.setProperty("border-radius", "0", "important");
		cell.style.setProperty(
			"box-shadow",
			"inset -1px 0 0 0 var(--background-modifier-border), inset 0 -1px 0 0 var(--background-modifier-border)",
			"important",
		);
	}

	private renderCell(
		grid: HTMLElement,
		d: number,
		dayKey: string,
		dayItems: CalItem[],
	): void {
		const cell = grid.createDiv({ cls: "vc-rc-cell" });
		const hasItems = dayItems.length > 0;
		const isToday = dayKey === todayDateKey();
		const isSelected = dayKey === this.selectedDate;
		const overdueCount = dayItems.filter((it) => it.overdue).length;
		if (hasItems) {
			// 悬浮提示随锚点变：三套日期不再混在同一句里
			cell.setAttribute("title", this.cellTitleParts(dayItems).join(" · ") || "有记录");
		}
		cell.style.setProperty("position", "relative", "important");
		cell.style.setProperty("aspect-ratio", "1 / 1");
		cell.style.setProperty("min-height", "48px");
		cell.style.setProperty("display", "flex");
		// 数字固定在上方，底部填充从下往上长 —— 50% 时不再把数字"腰斩"（用户 2026-09-30 反馈格子怪异）
		cell.style.setProperty("align-items", "flex-start", "important");
		cell.style.setProperty("justify-content", "center");
		cell.style.setProperty("padding-top", "4px", "important");
		// 扁平细线分隔（右侧 + 底部）：改用 box-shadow 画（合并处见文件下方 cellShadows）。
		// 原为 border + 65% 透明混合，深色主题下几乎看不见边界 → 半格填充（50%）会像"一块浮着的绿条"。
		// 换成主题原色 var(--background-modifier-border) 走 box-shadow：既清晰，
		// 又因 jsdom 的 CSSOM 会拒收「inline border + var()/color-mix」而唯一能被断言的写法。
		// 单元格底色改用极淡的透明叠加（而非 background-primary 实底）：避免深色主题下
		// 一排纯黑方块显得粗糙，同时保留 7×N 的格面质感；选中/填充/角标仍各自着色。
		cell.style.setProperty("background", "color-mix(in srgb, var(--text-normal) 5%, transparent)", "important");
		cell.style.setProperty("cursor", hasItems ? "pointer" : "default", "important");
		// 直角而非圆角：8px 圆角会把格子右下角约 8×8px 的背景变透明，而右下角标
		// （在读数量）恰好压在这块缺口上，视觉上像「掉到两格之间」。直角 + 右侧/底部
		// 细线才是本设计的意图（见上方「扁平细线分隔」）。overflow:visible 允许溢出。
		cell.style.setProperty("border-radius", "0", "important");
		cell.style.setProperty("overflow", "visible");
		if (isSelected) {
			cell.style.setProperty("background", "color-mix(in srgb, var(--vc-moss) 14%, var(--background-primary))", "important");
		}

		// 月历格子填充 = 完成度（已读 / 在读+已读），与下方时间轴文档条的「阅读进度」是两套算法：
		//  - 格子：只统计是否"读完"（已读=完成）；在读的进度条没满不算完成 → 完成度=已读数/总阅读数
		//  - 时间轴文档条：直接用 阅读进度（来自「阅读到」标记行，半自动），即便没读完也显示百分比
		const readingItems = dayItems.filter((it) => it.status === "在读");
		const doneItems = dayItems.filter((it) => it.status === "已读");
		const readingCount = readingItems.length;
		const readingTotal = readingItems.length + doneItems.length;
		const fillLevel = snapReadingLevel(
			readingTotal > 0 ? Math.round((doneItems.length / readingTotal) * 100) : 0,
		);

		const numWrap = cell.createDiv({ cls: "vc-rc-numwrap" });
		numWrap.style.setProperty("position", "relative", "important");
		numWrap.style.setProperty("display", "flex");
		numWrap.style.setProperty("align-items", "center");
		numWrap.style.setProperty("justify-content", "center");
		numWrap.style.setProperty("width", "34px");
		numWrap.style.setProperty("height", "34px");
		numWrap.style.setProperty("z-index", "1", "important"); // 压在底部填充之上

		const num = numWrap.createDiv({ cls: "vc-rc-num", text: String(d) });
		num.style.setProperty("font-size", "13px", "important");
		num.style.setProperty("font-weight", "600", "important");
		num.style.setProperty("color", "var(--text-normal)", "important");
		num.style.setProperty("line-height", "1", "important");
		num.style.setProperty("z-index", "1", "important");

		// 底部完成度填充（5 档高度，不遮数字）。
		// 内缩 + 顶部圆角 + 前缘高光线：原实现贴边平铺，50% 时像"一块浮在半空的绿条"，
		// 与格子边界分不清；内缩后它明确是"格子内部的一条进度条"，填到哪一目了然。
		if (fillLevel > 0) {
			const fill = cell.createDiv({ cls: "vc-rc-fill" });
			fill.style.setProperty("position", "absolute", "important");
			// 贴左/右/下边平铺，只留顶端圆角 —— 读作"格子被填充到 N%"，而非"格内浮着一条绿条"
			fill.style.setProperty("bottom", "0px", "important");
			fill.style.setProperty("left", "0px", "important");
			fill.style.setProperty("right", "0px", "important");
			// 高度即完成度百分比（100% = 满格）；不再做 -3px 留白，避免 50% 时边界切到数字
			fill.style.setProperty("height", `${fillLevel}%`, "important");
			fill.style.setProperty("border-radius", "4px 4px 0 0", "important");
			// 填充改用苔藓绿：填充高度代表「完成度」，用中性灰读不出这层语义
			fill.style.setProperty("background", "color-mix(in srgb, var(--vc-moss) 26%, transparent)", "important");
			// 水位线：维持一条柔和苔藓细线标"当前水位"（原 60% 过亮，压在数字上像被截断，降到 50%）
			fill.style.setProperty("box-shadow", "inset 0 1px 0 0 color-mix(in srgb, var(--vc-moss) 50%, transparent)", "important");
			fill.style.setProperty("pointer-events", "none", "important");
			fill.style.setProperty("z-index", "0", "important");
		}

		// 当天这批「全部读完」→ 左上角打勾。原先只靠灰色填充，看不出"读完了"；
		// 完成度在单本场景下几乎只有 0/100 两档，打勾是最直白的表达。
		if (readingTotal > 0 && doneItems.length === readingTotal) {
			const mark = cell.createSpan({ cls: "vc-rc-done-mark" });
			setIcon(mark, "check");
			mark.style.setProperty("position", "absolute", "important");
			mark.style.setProperty("top", "3px", "important");
			mark.style.setProperty("left", "4px", "important");
			mark.style.setProperty("font-size", "10px", "important");
			mark.style.setProperty("font-weight", "700", "important");
			mark.style.setProperty("line-height", "1", "important");
			mark.style.setProperty("color", "color-mix(in srgb, var(--vc-moss) 85%, #000)", "important");
			mark.style.setProperty("pointer-events", "none", "important");
			mark.style.setProperty("z-index", "2", "important");
		}

		// 「有在读、尚未完成」细标记：只是定性提示（这天有人在读但没读完），
		// 不表示任何进度百分比，因此不违反「只有变成已读才算完成」的规则。
		// 避免纯在读的日子（完成度 0）看起来像空单元格/坏了。
		if (readingTotal > 0 && doneItems.length === 0) {
			const active = cell.createDiv({ cls: "vc-rc-active" });
			active.style.setProperty("position", "absolute", "important");
			active.style.setProperty("bottom", "0", "important");
			active.style.setProperty("left", "0", "important");
			active.style.setProperty("right", "0", "important");
			// 收细为 3px 细线（原 6px 太厚，像在格子底部压了一块绿砖），
			// 只留一条「这天在读」的定性提示，不抢数字。
			active.style.setProperty("height", "3px", "important");
			active.style.setProperty("background", "color-mix(in srgb, var(--vc-moss) 62%, transparent)", "important");
			active.style.setProperty("border-radius", "2px 2px 0 0", "important");
			active.style.setProperty("pointer-events", "none", "important");
			active.style.setProperty("z-index", "0", "important");
		}

		// 右下角：在读数量（做成小药丸，避免裸数字飘在角落显突兀）
		if (readingCount > 0) {
			const badge = cell.createSpan({ cls: "vc-rc-count", text: String(readingCount) });
			badge.style.setProperty("position", "absolute", "important");
			badge.style.setProperty("bottom", "4px", "important");
			badge.style.setProperty("right", "4px", "important");
			badge.style.setProperty("display", "inline-flex", "important");
			badge.style.setProperty("align-items", "center", "important");
			badge.style.setProperty("justify-content", "center", "important");
			badge.style.setProperty("min-width", "15px", "important");
			badge.style.setProperty("height", "15px", "important");
			badge.style.setProperty("padding", "0 4px", "important");
			badge.style.setProperty("border-radius", "999px", "important");
			badge.style.setProperty("background", "color-mix(in srgb, var(--vc-moss) 20%, transparent)", "important");
			badge.style.setProperty("border", "1px solid color-mix(in srgb, var(--vc-moss) 45%, transparent)", "important");
			badge.style.setProperty("color", "color-mix(in srgb, var(--vc-moss) 95%, #000)", "important");
			badge.style.setProperty("font-size", "10px", "important");
			badge.style.setProperty("font-weight", "700", "important");
			badge.style.setProperty("line-height", "1", "important");
			badge.style.setProperty("z-index", "2", "important");
		}

		// 逾期红框 + 选中左竖条 + 格线（右侧/底部 hairline）：全部合并到一条 box-shadow（避免互相覆盖）。
		// 绘制层级 = 数组靠前者在上 → 红框 / 竖条必须排在格线之前，否则会被格线压住。
		// 必须用 ", " 连接：用空格会把多条阴影拼成一个非法值，CSSOM 会整体丢弃。
		const cellShadows: string[] = [];
		if (overdueCount > 0) {
			cell.classList.add("is-overdue");
			// 柔和低饱和淡红描边（温和提醒而非警示），细 1.5px，不与选中左竖条冲突
			cellShadows.push("inset 0 0 0 1.5px color-mix(in srgb, var(--vc-clay) 58%, transparent)");
		}
		if (isSelected) {
			cellShadows.push("inset 3px 0 0 var(--vc-moss)");
		}
		// 格线：放最后 = 最底层。让半格填充（50%）有明确边界可依，不再像"浮着的绿条"。
		cellShadows.push("inset -1px 0 0 0 var(--background-modifier-border)");
		cellShadows.push("inset 0 -1px 0 0 var(--background-modifier-border)");
		cell.style.setProperty("box-shadow", cellShadows.join(", "), "important");

		// 今日数字加粗/强调（已在环中体现，这里确保字色清晰）
		if (isToday) {
			num.style.setProperty("font-weight", "700", "important");
			num.style.setProperty("color", "color-mix(in srgb, var(--vc-moss) 85%, var(--text-normal))", "important");
		}
		if (isSelected) {
			num.style.setProperty("color", "color-mix(in srgb, var(--vc-moss) 95%, #000)", "important");
		}

		cell.addEventListener("click", () => {
			this.selectedDate = dayKey;
			this.doRender();
		});
	}

	/**
	 * 下半部分：时分时间轴（图 1 风格，优化版）。
	 * - 筛选「全部」：展示选中日期当天按 HH:mm 降序的记录（最像时间轴）。
	 * - 筛选「在读/已完成/逾期」：展示当月该状态记录，按时间降序。
	 * 左侧纤细竖线 + 圆点压线；右侧文件行（图标 + 文件名 + 时间 + 状态胶囊 + 定位书架按钮）。
	 * 整行点击直接打开笔记；「书架」按钮触发与书架视图联动定位。
	 */
	private renderTimeline(root: HTMLElement): void {
		const card = buildCard({ icon: "list", title: "时间线", content: document.createElement("div") });
		const body = card.querySelector(".vc-card-body") as HTMLElement;
		body.empty();
		body.addClass("vc-rc-tl-card");
		body.style.setProperty("padding", "10px 12px 12px");
		body.style.setProperty("overflow-y", "auto");
		body.style.setProperty("min-height", "0", "important"); // 关键：允许收缩，否则内部滚动失效
		body.style.setProperty("flex", "1 1 auto", "important");
		// 主题兜底（R10）：主题/外部 CSS 可能把 .vc-card-body 设成 flex 并 justify-content:flex-end，
		// 导致内容被顶到底部、上方留大片空白。这里用内联 !important 显式锁成「顶部对齐」。
		body.style.setProperty("display", "flex", "important");
		body.style.setProperty("flex-direction", "column", "important");
		body.style.setProperty("justify-content", "flex-start", "important");
		body.style.setProperty("align-items", "stretch", "important");
		// 卡片本身作为 flex 链的一环：占满剩余高度，内部由 body 滚动
		card.style.setProperty("flex", "1 1 auto", "important");
		card.style.setProperty("min-height", "120px", "important");
		card.style.setProperty("overflow", "hidden", "important");
		card.style.setProperty("justify-content", "flex-start", "important");
		root.appendChild(card); // 先挂载卡片，保证下面「空态提前 return」也能显示

		const byDate = this.buildAnchorIndex();

		// 时间线范围：单日 / 本周。逾期是跨月总账，不参与周过滤（也不显示范围切换）。
		const showScope = this.filter !== "overdue";
		const useWeek = this.weekScope && showScope;
		const weekKeys = this.weekKeysOf(this.selectedDate);
		const weekSet = new Set(weekKeys);

		let list: CalItem[];
		if (this.filter === "all") {
			// 周视图：把 7 天按锚点归集到的记录并起来（渲染时再按天插入分隔小标题）
			list = useWeek
				? weekKeys.flatMap((k) => byDate.get(k) ?? [])
				: (byDate.get(this.selectedDate) ?? []);
		} else if (this.filter === "reading") {
			// 全库在读（用户 2026-10-11：从「本月」升级为全库总账，与逾期一致）
			list = this.items.filter((it) => it.status === "在读");
		} else if (this.filter === "done") {
			// 全库已读
			list = this.items.filter((it) => it.status === "已读");
		} else {
			// 逾期是「待处理事项」，不应随浏览月份消失：展示**全库所有未还清的逾期笔记**
			// （跨月常驻，按逾期天数降序）。月历格子上的红框仍按当月体现——
			// 二者是「总账」与「月视图」的关系：格子看分布，此列表看全部欠账。
			list = sortOverdueDesc(
				this.items.filter((it) => it.overdue),
				(d) => this.daysFromToday(d),
			);
		}
		// 「在读 / 已完成」本就是本月口径，周视图再裁到这一周
		if (useWeek && this.filter !== "all") {
			list = list.filter((it) => weekSet.has(this.anchorDateOf(it) ?? ""));
		}
		if (this.filter !== "overdue") list = sortByTimeDesc(list);

		// 标题区：日期胶囊（贴近时间轴，承载「选中日 + 星期」上下文）+ 右侧筛选类型
		const titleRow = body.createDiv({ cls: "vc-rc-tl-titlerow" });
		titleRow.style.setProperty("display", "flex");
		titleRow.style.setProperty("align-items", "center");
		titleRow.style.setProperty("gap", "8px");
		titleRow.style.setProperty("margin-bottom", "12px");

		// 日期胶囊：把「时分/日期」信息放在时间轴附近（Fitts 定律：上下文就近）
		const [y, m, d] = this.selectedDate.split("-").map(Number);
		const wdNames = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
		const wd = wdNames[new Date(y, m - 1, d).getDay()];
		const [, sm, sd] = weekKeys[0].split("-").map(Number);
		const [, em, ed] = weekKeys[6].split("-").map(Number);
		const pill = titleRow.createDiv({ cls: "vc-rc-datepill" });
		// 周视图显示整周区间（周日→周六，与列表实际范围一致）；单日显示「M月D日 周X」
		pill.textContent = useWeek ? `${sm}月${sd}日 – ${em}月${ed}日` : `${m}月${d}日 ${wd}`;
		pill.style.setProperty("display", "inline-flex");
		pill.style.setProperty("align-items", "center");
		pill.style.setProperty("font-size", "13px", "important");
		pill.style.setProperty("font-weight", "700", "important");
		pill.style.setProperty("color", "var(--vc-moss)", "important");
		pill.style.setProperty("background", "color-mix(in srgb, var(--vc-moss) 14%, var(--background-primary))", "important");
		pill.style.setProperty("border", "1px solid color-mix(in srgb, var(--vc-moss) 40%, transparent)", "important");
		pill.style.setProperty("border-radius", "999px", "important");
		pill.style.setProperty("padding", "4px 12px");

		// 范围切换：单日 / 本周。用户反馈「想直接看一周的时间线，好像没有」——补上这个入口。
		// 逾期不显示（它是跨月总账，按周裁没有意义）。
		if (showScope) {
			const scopeWrap = titleRow.createDiv({ cls: "vc-rc-scope" });
			scopeWrap.style.setProperty("display", "inline-flex", "important");
			scopeWrap.style.setProperty("align-items", "center", "important");
			scopeWrap.style.setProperty("gap", "2px");
			scopeWrap.style.setProperty("padding", "2px");
			scopeWrap.style.setProperty("border-radius", "999px", "important");
			scopeWrap.style.setProperty("background", "var(--background-secondary)", "important");
			scopeWrap.style.setProperty("border", "1px solid var(--background-modifier-border)", "important");
			// 时间线「精简」时把范围切换一并收起，把高度让给列表（用户 2026-09-30：移动端仍局促）
			if (this.statsCollapsed) scopeWrap.style.setProperty("display", "none", "important");
			const scopeDefs: [boolean, string, string][] = [
				[false, "单日", "只看选中这一天"],
				[true, "本周", "看选中日所在整周（周日→周六），记录按天分组"],
			];
			for (const [val, label, tip] of scopeDefs) {
				const b = scopeWrap.createEl("button", { cls: "vc-rc-scope-btn", text: label });
				b.setAttribute("title", tip);
				const sel = this.weekScope === val;
				b.classList.toggle("is-active", sel);
				b.style.setProperty("font-size", "11px", "important");
				b.style.setProperty("padding", "1px 9px");
				b.style.setProperty("line-height", "1.5", "important");
				b.style.setProperty("border-radius", "999px", "important");
				b.style.setProperty("border", "none", "important");
				b.style.setProperty("cursor", "pointer", "important");
				if (sel) {
					b.style.setProperty("background", "color-mix(in srgb, var(--vc-moss) 22%, transparent)", "important");
					b.style.setProperty("color", "color-mix(in srgb, var(--vc-moss) 95%, #000)", "important");
					b.style.setProperty("font-weight", "700", "important");
				} else {
					b.style.setProperty("background", "transparent", "important");
					b.style.setProperty("color", "var(--text-muted)", "important");
				}
				b.addEventListener("click", () => {
					if (this.weekScope === val) return;
					this.weekScope = val;
					this.doRender();
				});
			}
		}

		const allLabel =
			this.anchor === "added" ? "添加记录" : this.anchor === "done" ? "完成记录" : "到期安排";
		const filterTxt =
			this.filter === "all"
				? allLabel
				: this.filter === "reading"
					? "在读（全库）"
					: this.filter === "done"
						? "已完成（全库）"
						: "逾期（全部月份）";
		const sub = titleRow.createDiv({ cls: "vc-rc-tl-sub" });
		sub.textContent = useWeek ? `${filterTxt} · 本周` : filterTxt;
		sub.style.setProperty("font-size", "12px", "important");
		sub.style.setProperty("color", "var(--text-muted)", "important");
		sub.style.setProperty("margin-left", "auto");
		// 精简态隐藏副标题，只留日期胶囊与精简开关
		if (this.statsCollapsed) sub.style.setProperty("display", "none", "important");

		if (list.length === 0) {
			const empty = body.createDiv({ cls: "vc-rc-tl-empty" });
			empty.setText(this.filter === "overdue" ? "没有逾期笔记 🎉" : "这一天还没有记录");
			empty.style.setProperty("font-size", "12px", "important");
			empty.style.setProperty("color", "var(--text-muted)", "important");
			empty.style.setProperty("text-align", "center", "important");
			empty.style.setProperty("padding", "24px 0");
			// B：空态给出口 —— 一键跳到最近有记录的一天，而不是让用户自己翻月历找
			if (this.filter !== "overdue") {
				const latest = this.latestAnchorDate();
				if (latest && latest !== this.selectedDate) {
					const jump = body.createEl("button", {
						cls: "vc-rc-tl-jump",
						text: `跳到最近有记录的一天（${latest.slice(5)}）`,
					});
					jump.style.setProperty("display", "block", "important");
					jump.style.setProperty("margin", "0 auto 8px", "important");
					jump.style.setProperty("font-size", "11px", "important");
					jump.style.setProperty("padding", "4px 12px");
					jump.style.setProperty("border-radius", "999px", "important");
					jump.style.setProperty("border", "1px solid color-mix(in srgb, var(--vc-moss) 45%, transparent)", "important");
					jump.style.setProperty("background", "transparent", "important");
					jump.style.setProperty("color", "var(--vc-moss)", "important");
					jump.style.setProperty("cursor", "pointer", "important");
					jump.addEventListener("click", () => {
						this.gotoDate(latest);
						this.doRender();
					});
				}
			}
			return;
		}

		// 概览条：放在时分胶囊/文档条之前，一句话交代这批记录的量级。
		// 统计口径 = 当前实际展示的 list（筛选「全部」时=选中当天；其它筛选=当月该状态）。
		const sReading = list.filter((it) => it.status === "在读").length;
		const sDone = list.filter((it) => it.status === "已读").length;
		const sTotal = sReading + sDone;
		// 完成度 = 已读 / (在读+已读)，与月历格子同一套算法（不掺阅读进度）
		const sCompletion = sTotal > 0 ? Math.round((sDone / sTotal) * 100) : 0;
		// 平均进度只在「有标记过进度的笔记」上求平均，否则显示 —（避免无标记笔记把均值拉成假的 0%）
		const withProg = list.filter((it) => it.progress > 0);
		const sAvgProg =
			withProg.length > 0
				? Math.round(withProg.reduce((s, it) => s + it.progress, 0) / withProg.length)
				: null;
		const sWords = list.reduce((s, it) => s + it.words, 0);

		// 统计行收起/展开：只在有记录时出现；收起后把高度让给下方列表（用户要「尽可能多可收起」）
		const statsToggle = titleRow.createEl("button", {
			cls: "vc-rc-tl-statstoggle",
			text: this.statsCollapsed ? "▸ 精简" : "▾ 精简",
		});
		statsToggle.setAttribute("aria-label", this.statsCollapsed ? "展开时间线头部" : "精简时间线头部");
		statsToggle.setAttribute(
			"title",
			this.statsCollapsed ? "展开时间线头部" : "收起范围切换与统计，把空间让给列表",
		);
		statsToggle.style.setProperty("font-size", "11px", "important");
		statsToggle.style.setProperty("padding", "1px 8px", "important");
		statsToggle.style.setProperty("border-radius", "999px", "important");
		statsToggle.style.setProperty("border", "1px solid var(--background-modifier-border)", "important");
		statsToggle.style.setProperty("background", "transparent", "important");
		statsToggle.style.setProperty("color", "var(--text-muted)", "important");
		statsToggle.style.setProperty("cursor", "pointer", "important");
		statsToggle.addEventListener("click", () => {
			this.statsCollapsed = !this.statsCollapsed;
			this.persistCollapse();
			this.doRender();
		});

		const stats = body.createDiv({ cls: "vc-rc-tl-stats" });
		stats.style.setProperty("display", "flex", "important");
		stats.style.setProperty("flex-wrap", "wrap");
		stats.style.setProperty("align-items", "center");
		stats.style.setProperty("gap", "4px");
		// BH-19：这一行原本下边距 12px，展开时把列表又往下推一截，收紧到 6px
		stats.style.setProperty("margin-bottom", "6px");
		stats.style.setProperty("flex-shrink", "0", "important");
		if (this.statsCollapsed) stats.style.setProperty("display", "none", "important");

		const addStat = (label: string, value: string, accent?: string, tip?: string) => {
			const chip = stats.createDiv({ cls: "vc-rc-tl-stat" });
			chip.style.setProperty("display", "inline-flex", "important");
			chip.style.setProperty("align-items", "baseline", "important");
			chip.style.setProperty("gap", "4px");
			chip.style.setProperty("padding", "3px 8px");
			chip.style.setProperty("border-radius", "999px", "important");
			chip.style.setProperty("background", "var(--background-primary)", "important");
			chip.style.setProperty("border", "1px solid var(--background-modifier-border)", "important");
			if (tip) chip.setAttribute("title", tip);
			const l = chip.createSpan({ text: label });
			l.style.setProperty("font-size", "10px", "important");
			l.style.setProperty("color", "var(--text-faint)", "important");
			const v = chip.createSpan({ text: value });
			v.style.setProperty("font-size", "11px", "important");
			v.style.setProperty("font-weight", "700", "important");
			v.style.setProperty("color", accent ?? "var(--text-normal)", "important");
			v.style.setProperty("font-variant-numeric", "tabular-nums", "important");
		};
		// 精简：把「在读 / 已读 / 完成度%」三个芯片合并成一个 `完成度 已完成/总数` 分数，
		// 省掉一行空间（窄侧栏尤其明显），同时保留「完成了几本 / 一共几本」的完整语义（如 0/2）。
		// 完成度口径不变 = 已读 / (在读 + 已读)，与月历格子填充同源；明细放 title 不丢失。
		addStat(
			"完成度",
			`${sDone}/${sTotal}`,
			"color-mix(in srgb, var(--vc-moss) 92%, #000)",
			`完成度 = 已读 / 共（在读 + 已读）：在读 ${sReading} 本 · 已读 ${sDone} 本 · 共 ${sTotal} 本（${sCompletion}%）`,
		);
		addStat(
			"阅读进度",
			sAvgProg === null ? "—" : `${sAvgProg}%`,
			"var(--text-normal)",
			"阅读进度 = 正文「📖 阅读到」标记行的平均值（半自动），没读完也有百分比",
		);
		addStat("总字数", `${formatWordCount(sWords)} 字`);

		// 时间轴：竖线在最左，行内容右移 26px 给圆点留位。
		// 时分胶囊已改为「行内首行」（见 renderTimelineRow），不再占用竖线左侧 52px → 窄屏可读。
		const axis = body.createDiv({ cls: "vc-rc-tl-axis" });
		axis.style.setProperty("position", "relative", "important");
		axis.style.setProperty("padding-left", "26px");
		axis.style.setProperty(
			"border-left",
			"1.5px solid color-mix(in srgb, var(--background-modifier-border) 80%, transparent)",
			"important",
		);
		axis.style.setProperty("margin-left", "5px");

		// 列表渲染：全局口径（在读/已读/逾期）按「年 → 月 → 日」三层分组；日/周口径只按天分隔。
		const globalList =
			this.filter === "reading" || this.filter === "done" || this.filter === "overdue";
		if (globalList) {
			// 按「分组日」降序，保证年/月/日三级标题单调
			list = [...list].sort((a, b) =>
				(this.groupDateOf(b) ?? "").localeCompare(this.groupDateOf(a) ?? ""),
			);
		}
		let lastYear = "";
		let lastMonth = "";
		let lastDay = "";
		for (const it of list) {
			const dayKey = globalList ? (this.groupDateOf(it) ?? "") : (this.anchorDateOf(it) ?? "");
			if (globalList && dayKey) {
				const y = dayKey.slice(0, 4);
				const mo = dayKey.slice(0, 7);
				if (y !== lastYear) {
					this.renderYearHeader(axis, y);
					lastYear = y;
					lastMonth = "";
					lastDay = "";
				}
				if (mo !== lastMonth) {
					this.renderMonthHeader(axis, mo);
					lastMonth = mo;
					lastDay = "";
				}
				if (dayKey !== lastDay) {
					lastDay = dayKey;
					this.renderDayHeader(axis, dayKey, byDate.get(dayKey) ?? []);
				}
			} else if (useWeek && dayKey && dayKey !== lastDay) {
				lastDay = dayKey;
				this.renderDayHeader(axis, dayKey, byDate.get(dayKey) ?? []);
			}
			this.renderTimelineRow(axis, it);
		}
	}

	/**
	 * 选中日所在「周」的 7 个日期键（周日→周六）。
	 * 与月历折叠态、变动日历的周起始保持一致（周日为起点）。
	 */
	private weekKeysOf(dateKey: string): string[] {
		const [y, m, d] = dateKey.split("-").map(Number);
		const base = new Date(y, m - 1, d);
		const start = new Date(base);
		start.setDate(base.getDate() - base.getDay()); // 回退到本周日
		const keys: string[] = [];
		for (let i = 0; i < 7; i++) {
			const dt = new Date(start);
			dt.setDate(start.getDate() + i);
			keys.push(`${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`);
		}
		return keys;
	}

	/** 周视图的「某天」分隔小标题（9月7日 周一 · N 条 + 右侧延伸细线）。 */
	private renderDayHeader(axis: HTMLElement, dayKey: string, items: CalItem[]): void {
		const [y, m, d] = dayKey.split("-").map(Number);
		const wdNames = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
		const wd = wdNames[new Date(y, m - 1, d).getDay()];
		const head = axis.createDiv({ cls: "vc-rc-tl-dayhead" });
		head.style.setProperty("display", "flex", "important");
		head.style.setProperty("align-items", "center", "important");
		head.style.setProperty("gap", "6px");
		head.style.setProperty("margin", "8px 0 6px", "important");
		const label = head.createSpan({ text: `${m}月${d}日 ${wd}` });
		label.style.setProperty("font-size", "11px", "important");
		label.style.setProperty("font-weight", "700", "important");
		label.style.setProperty(
			"color",
			dayKey === todayDateKey() ? "color-mix(in srgb, var(--vc-moss) 92%, #000)" : "var(--text-normal)",
			"important",
		);
		const cnt = head.createSpan({ text: `${items.length} 条` });
		cnt.style.setProperty("font-size", "10px", "important");
		cnt.style.setProperty("color", "var(--text-faint)", "important");
		const line = head.createSpan();
		line.style.setProperty("flex", "1", "important");
		line.style.setProperty("height", "1px", "important");
		line.style.setProperty("background", "color-mix(in srgb, var(--background-modifier-border) 80%, transparent)", "important");
	}

	/**
	 * 时间轴单行：左侧圆点精确压在竖线中心 + 右侧文件信息。
	 * 整行点击 → 直接打开笔记；行尾「书架」图标 → 与书架视图联动定位。
	 */
	private renderTimelineRow(axis: HTMLElement, it: CalItem): void {
		const row = axis.createDiv({ cls: "vc-rc-tl-row" });
		row.style.setProperty("position", "relative", "important");
		row.style.setProperty("padding", "2px 0 14px");

		// 圆点：压在时间轴竖线上，与本行「时分胶囊」对齐。
		// 三态配色区分：逾期=陶土红实心 / 已读=柔化青苔（沉淀感）/ 在读=青苔实心。
		const dot = row.createDiv({ cls: "vc-rc-tl-dot" });
		dot.style.setProperty("position", "absolute", "important");
		dot.style.setProperty("left", "-30px", "important"); // 对齐竖线中心（axis padding-left:26px + 半径 4.5px）
		dot.style.setProperty("top", "5px", "important");
		dot.style.setProperty("width", "9px");
		dot.style.setProperty("height", "9px");
		dot.style.setProperty("border-radius", "50%", "important");
		dot.style.setProperty("border", "2px solid var(--background-primary)", "important");
		dot.style.setProperty("box-sizing", "border-box", "important");
		dot.style.setProperty(
			"background",
			it.overdue
				? "var(--vc-clay)"
				: it.status === "已读"
					? "color-mix(in srgb, var(--vc-moss) 55%, var(--background-secondary))"
					: "var(--vc-moss)",
			"important",
		);

		// 行 1（独立）：时分胶囊。放在文档条上方而非竖线左侧——窄屏无需为左侧预留 52px 横向空间。
		// 旧笔记没有精确添加时间（getAddedAt 回退成「开始日期 00:00」）→ 显示「—」而非伪造的 00:00
		// 时分胶囊：真实添加时间 → HH:mm；无精确时分但有开始日期 → 「—」；
		// 以「已读日期」兜底进入（直接标已读、无添加时间）→ 显示「完成」，明确这一天是读完日。
		let timeTxt = "—";
		let timeTitle = "";
		if (it.viaDone) {
			timeTxt = "完成";
			timeTitle = "直接标记为已读、无添加时间，按「已读日期」定位到这一天（完成日）";
		} else if (it.hasTime) {
			timeTxt = it.timeKey;
		} else {
			timeTitle = "旧笔记只记录了「开始日期」，没有精确的添加时分";
		}
		const time = row.createSpan({ cls: "vc-rc-tl-time", text: timeTxt });
		if (timeTitle) time.setAttribute("title", timeTitle);
		time.style.setProperty("display", "inline-flex", "important");
		time.style.setProperty("align-items", "center", "important");
		time.style.setProperty("margin-bottom", "4px");
		time.style.setProperty("padding", "1px 8px");
		time.style.setProperty("border-radius", "999px", "important");
		time.style.setProperty("background", "var(--background-secondary)", "important");
		time.style.setProperty("font-size", "11px", "important");
		time.style.setProperty("font-weight", "600", "important");
		time.style.setProperty("line-height", "1.5", "important");
		time.style.setProperty("font-variant-numeric", "tabular-nums", "important");
		time.style.setProperty(
			"color",
			!it.hasTime
				? "var(--text-faint)"
				: it.overdue
					? "color-mix(in srgb, var(--vc-clay) 85%, #000)"
					: "var(--text-muted)",
			"important",
		);

		// 右侧主行（整行可点，直接打开笔记）：纵向 = 主行（文件名+状态）+ 副行（字数·日期）
		const main = row.createDiv({ cls: "vc-rc-tl-main" });
		main.style.setProperty("display", "flex");
		main.style.setProperty("flex-direction", "column");
		main.style.setProperty("gap", "3px");
		main.style.setProperty("padding", "6px 8px");
		main.style.setProperty("border-radius", "var(--radius-s)", "important");
		main.style.setProperty("background", "var(--background-secondary)", "important");
		main.style.setProperty("border", "1px solid var(--background-modifier-border)", "important");
		main.style.setProperty("cursor", "pointer", "important");
		main.style.setProperty("transition", "background-color .12s ease, border-color .12s ease", "important");
		main.addEventListener("mouseenter", () => {
			main.style.setProperty("background", "var(--interactive-hover)", "important");
			main.style.setProperty("border-color", "color-mix(in srgb, var(--vc-moss) 40%, transparent)", "important");
		});
		main.addEventListener("mouseleave", () => {
			main.style.setProperty("background", "var(--background-secondary)", "important");
			main.style.setProperty("border-color", "var(--background-modifier-border)", "important");
		});
		main.addEventListener("click", () => {
			// 整行点击：直接打开笔记本身（不再自动拉起书架）
			void this.plugin.app.workspace.getLeaf(false).openFile(it.file);
		});

		// ═══ 文档条三行制（窄屏友好：每行各司其职，不互相争宽度）═══
		// 行 1：图标 + 文档名称（长名自然折行，不裁剪、不省略号）
		const l1 = main.createDiv({ cls: "vc-rc-tl-l1" });
		l1.style.setProperty("display", "flex");
		l1.style.setProperty("align-items", "flex-start");
		l1.style.setProperty("gap", "6px");

		const ext = it.file.extension.toLowerCase();
		const iconName = ext === "pdf" ? "file-text" : ext === "epub" ? "book-open" : "file";
		const ico = l1.createSpan({ cls: "vc-rc-tl-ico" });
		setIcon(ico, iconName);
		ico.style.setProperty("color", "var(--text-muted)", "important");
		ico.style.setProperty("flex-shrink", "0", "important");
		ico.style.setProperty("margin-top", "1px");

		const name = l1.createSpan({ cls: "vc-rc-tl-name" });
		name.setText(it.file.basename);
		name.style.setProperty("flex", "1");
		name.style.setProperty("min-width", "0");
		name.style.setProperty("font-size", "13px", "important");
		name.style.setProperty("font-weight", "600", "important");
		name.style.setProperty("color", "var(--text-normal)", "important");
		name.style.setProperty("line-height", "1.35", "important");
		name.style.setProperty("white-space", "normal", "important");
		name.style.setProperty("word-break", "break-word", "important");
		name.style.setProperty("overflow-wrap", "anywhere", "important");

		// 行 2：阅读进度 + 状态胶囊 + 「书架」按钮
		const l2 = main.createDiv({ cls: "vc-rc-tl-l2" });
		l2.style.setProperty("display", "flex");
		l2.style.setProperty("align-items", "center");
		l2.style.setProperty("gap", "6px");
		l2.style.setProperty("flex-wrap", "wrap");
		l2.style.setProperty("padding-left", "20px"); // 与行 1 的文本起始对齐（图标宽 + gap）

		// 阅读进度：该文档自身的阅读进度（来自「阅读到」标记行，10 步进无个位；
		// 已读笔记在标记时已强制 阅读进度=100，故直接视为 100%）。
		// 任意已标记/已读的笔记都展示一个细进度条 + 百分比；无进度则不显示。
		const rawPct = Math.round(it.progress / 10) * 10;
		const progPct = it.status === "已读" && rawPct <= 0 ? 100 : rawPct;
		if (progPct > 0) {
			const progWrap = l2.createSpan({ cls: "vc-rc-tl-prog" });
			progWrap.style.setProperty("display", "inline-flex", "important");
			progWrap.style.setProperty("align-items", "center", "important");
			progWrap.style.setProperty("gap", "5px", "important");
			progWrap.style.setProperty("flex-shrink", "0", "important");

			const track = progWrap.createSpan({ cls: "vc-rc-tl-prog-track" });
			track.style.setProperty("display", "inline-block", "important");
			track.style.setProperty("width", "42px", "important");
			track.style.setProperty("height", "4px", "important");
			track.style.setProperty("border-radius", "999px", "important");
			track.style.setProperty(
				"background",
				"color-mix(in srgb, var(--vc-moss) 22%, transparent)",
				"important",
			);
			track.style.setProperty("overflow", "hidden", "important");
			const fill = track.createSpan({ cls: "vc-rc-tl-prog-fill" });
			fill.style.setProperty("display", "block", "important");
			fill.style.setProperty("height", "100%", "important");
			fill.style.setProperty("width", `${progPct}%`, "important");
			fill.style.setProperty("border-radius", "999px", "important");
			fill.style.setProperty("background", "var(--vc-moss)", "important");

			const txt = progWrap.createSpan({ cls: "vc-rc-tl-prog-txt" });
			txt.setText(`${progPct}%`);
			txt.style.setProperty("font-size", "11px", "important");
			txt.style.setProperty(
				"color",
				"color-mix(in srgb, var(--vc-moss) 80%, var(--text-normal))",
				"important",
			);
			txt.style.setProperty("font-variant-numeric", "tabular-nums", "important");
		}

		// 状态胶囊
		const tag = l2.createSpan({ cls: "vc-rc-tl-tag" });
		tag.style.setProperty("flex-shrink", "0", "important");
		tag.style.setProperty("font-size", "10px", "important");
		tag.style.setProperty("line-height", "1", "important");
		tag.style.setProperty("padding", "2px 7px");
		tag.style.setProperty("border-radius", "999px", "important");
		if (it.overdue) {
			tag.setText("逾期");
			tag.style.setProperty("color", "color-mix(in srgb, var(--vc-clay) 90%, #000)", "important");
			tag.style.setProperty("background", "color-mix(in srgb, var(--vc-clay) 16%, transparent)", "important");
		} else if (it.status === "已读") {
			tag.setText("已完成");
			tag.style.setProperty("color", "var(--text-muted)", "important");
			tag.style.setProperty("background", "var(--background-modifier-border)", "important");
		} else {
			tag.setText("在读");
			tag.style.setProperty("color", "color-mix(in srgb, var(--vc-moss) 90%, #000)", "important");
			tag.style.setProperty("background", "color-mix(in srgb, var(--vc-moss) 16%, transparent)", "important");
		}

		// 「更多」菜单：把逾期处理（延期/标已读）与书架定位、打开笔记收敛进一个 ⋯ 按钮，
		// 不再让行尾塞满按钮（用户 2026-10-11：收敛交互按钮，采用更多菜单）。
		// 「延期 7 天」按「今天 +7」而不是「原计划日 +7」：逾期很久的书 +7 天仍会落在过去。
		const more = l2.createEl("button", { cls: "vc-rc-tl-more", text: "⋯" });
		more.setAttribute("aria-label", "更多操作");
		more.setAttribute("title", "更多操作");
		more.style.setProperty("flex-shrink", "0", "important");
		more.style.setProperty("margin-left", "auto", "important");
		more.style.setProperty("display", "inline-flex");
		more.style.setProperty("align-items", "center");
		more.style.setProperty("justify-content", "center");
		more.style.setProperty("width", "22px");
		more.style.setProperty("height", "22px");
		more.style.setProperty("padding", "0");
		more.style.setProperty("font-size", "15px", "important");
		more.style.setProperty("line-height", "1", "important");
		more.style.setProperty("border-radius", "999px", "important");
		// 2026-10-29 · 用户要求「去掉时间轴里文件更多操作的方框」：无框、透明底，hover 才出现底色
		more.style.setProperty("border", "none", "important");
		more.style.setProperty("background", "transparent", "important");
		more.style.setProperty("color", "var(--text-muted)", "important");
		more.style.setProperty("cursor", "pointer", "important");
		more.addEventListener("mouseenter", () => {
			more.style.setProperty("background", "var(--background-modifier-hover)", "important");
			more.style.setProperty("color", "var(--text-normal)", "important");
		});
		more.addEventListener("mouseleave", () => {
			more.style.setProperty("background", "transparent", "important");
			more.style.setProperty("color", "var(--text-muted)", "important");
		});
		more.addEventListener("click", (e) => {
			e.stopPropagation(); // 不触发整行打开
			const menu = new Menu();
			if (it.overdue) {
				menu.addItem((i) =>
					i.setTitle("延期 7 天").setIcon("calendar-plus").onClick(() => void this.postpone(it, 7)),
				);
				menu.addItem((i) =>
					i.setTitle("标已读").setIcon("check").onClick(() => void this.markDone(it)),
				);
			}
			menu.addItem((i) =>
				i
					.setTitle("在书架中定位")
					.setIcon("book")
					.onClick(() => void this.plugin.focusBookshelfNote(it.file.path)),
			);
			menu.addItem((i) =>
				i
					.setTitle("打开笔记")
					.setIcon("file-text")
					.onClick(() => void this.plugin.app.workspace.getLeaf(false).openFile(it.file)),
			);
			menu.showAtMouseEvent(e);
		});

		// 行 3：字数（左） + 计划/已读/逾期日期（右）
		const l3 = main.createDiv({ cls: "vc-rc-tl-l3" });
		l3.style.setProperty("display", "flex");
		l3.style.setProperty("align-items", "center");
		l3.style.setProperty("justify-content", "space-between");
		l3.style.setProperty("gap", "8px");
		l3.style.setProperty("padding-left", "20px");

		const words = l3.createSpan({ cls: "vc-rc-tl-words" });
		words.setText(`${formatWordCount(it.words)} 字`);
		words.style.setProperty("font-size", "11px", "important");
		words.style.setProperty("color", "var(--text-faint)", "important");
		words.style.setProperty("flex-shrink", "0", "important");
		words.style.setProperty("font-variant-numeric", "tabular-nums", "important");

		// 日期标签：已读→已读日；逾期→红色逾期日；其余→计划日
		const dateLabel = l3.createSpan({ cls: "vc-rc-tl-datelabel" });
		let dateTxt = "";
		let dateColor = "var(--text-faint)";
		if (it.status === "已读") {
			const done = it.done ? it.done.slice(5) : it.dateKey.slice(5);
			dateTxt = `完成于 ${done}`;
		} else if (it.overdue) {
			// 逾期列表跨月展示：日期标签带「逾期天数」+ 完整计划日（含年份），
			// 避免只看 MM-DD 时跨月/跨年混淆。
			const plan = it.plan ?? "";
			const days = plan ? this.daysFromToday(plan) : 0;
			dateTxt = plan ? `逾期 ${days} 天 · 计划 ${plan}` : "逾期 · 未设计划";
			dateColor = "color-mix(in srgb, var(--vc-clay) 85%, #000)";
		} else {
			const plan = it.plan ? it.plan.slice(5) : "未设计划";
			dateTxt = `计划 ${plan}`;
		}
		dateLabel.setText(dateTxt);
		dateLabel.style.setProperty("font-size", "11px", "important");
		dateLabel.style.setProperty("color", dateColor, "important");
		dateLabel.style.setProperty("flex-shrink", "0", "important");
		dateLabel.style.setProperty("font-variant-numeric", "tabular-nums", "important");
	}

	/** 全局口径下条目归到哪一天（分组用）：已读→已读日；逾期→计划日；在读→添加/开始日。 */
	private groupDateOf(it: CalItem): string {
		if (this.filter === "done" && it.done && DATE_RE.test(it.done)) return it.done;
		if (this.filter === "overdue" && it.plan && DATE_RE.test(it.plan)) return it.plan;
		return this.anchorDateOf(it) ?? "";
	}

	/** 全局口径分隔标题：年。 */
	private renderYearHeader(axis: HTMLElement, year: string): void {
		const head = axis.createDiv({ cls: "vc-rc-tl-yearhead", text: `${year} 年` });
		head.style.setProperty("font-size", "13px", "important");
		head.style.setProperty("font-weight", "800", "important");
		head.style.setProperty("color", "var(--text-normal)", "important");
		head.style.setProperty("margin", "12px 0 4px", "important");
	}

	/** 全局口径分隔标题：月。 */
	private renderMonthHeader(axis: HTMLElement, monthKey: string): void {
		const m = Number(monthKey.slice(5, 7));
		const head = axis.createDiv({ cls: "vc-rc-tl-monthhead", text: `${m} 月` });
		head.style.setProperty("font-size", "12px", "important");
		head.style.setProperty("font-weight", "700", "important");
		head.style.setProperty("color", "color-mix(in srgb, var(--vc-moss) 88%, #000)", "important");
		head.style.setProperty("margin", "8px 0 2px", "important");
	}

	/**
	 * 「阅读概况」卡：接入阅读会话采集数据（总时长 / 会话次数 / 覆盖笔记 / 最后阅读）。
	 * 数据来自 reading-session（失焦/弹窗/空闲时暂停），无数据时给出开启指引。
	 */
	private renderReadingOverview(host: HTMLElement): void {
		// 2026-10-29 · 用户要求：把「读书日历」头卡与「阅读概况」合并成一张卡。
		// 原来它是独立 .vc-card（图标 + 标题栏 + 内边距 + 卡片间距各一份），
		// 完全收起其它区域后仍占约 1/3 屏。现在直接追加进头卡 body：
		// 一条细分隔线 + 一行小标题 + 一行胶囊，不再单独占一张卡。
		const sep = host.createDiv({ cls: "vc-rc-overview-sep" });
		sep.style.setProperty("margin", "6px 0 4px", "important");
		sep.style.setProperty(
			"border-top",
			"1px solid color-mix(in srgb, var(--background-modifier-border) 70%, transparent)",
			"important",
		);

		const head = host.createDiv({ cls: "vc-rc-overview-inline-head", text: "阅读概况" });
		head.style.setProperty("font-size", "11px", "important");
		head.style.setProperty("font-weight", "600", "important");
		head.style.setProperty("color", "var(--text-muted)", "important");
		head.style.setProperty("margin-bottom", "4px", "important");

		const body = host.createDiv({ cls: "vc-rc-overview-inline" });
		body.style.setProperty("display", "flex", "important");
		body.style.setProperty("flex-wrap", "wrap", "important");
		body.style.setProperty("align-items", "center", "important");
		body.style.setProperty("gap", "6px", "important");
		body.style.setProperty("padding", "0", "important");

		let totalSecs = 0;
		let totalSessions = 0;
		let lastTs = 0;
		let covered = 0;
		for (const st of Object.values(this.sessionStats ?? {})) {
			if (!st || st.secs <= 0) continue;
			totalSecs += st.secs;
			totalSessions += st.sessions;
			lastTs = Math.max(lastTs, st.lastTs);
			covered++;
		}
		if (covered === 0) {
			const empty = body.createDiv({
				cls: "vc-rc-ro-empty",
				text: "暂无阅读会话记录（设置 → 书架与阅读 → 阅读会话采集 可开启）",
			});
			empty.style.setProperty("font-size", "11px", "important");
			empty.style.setProperty("color", "var(--text-faint)", "important");
			return; // 已合并进头卡，不再自行 append
		}
		const chip = (label: string, value: string, tip?: string) => {
			const c = body.createDiv({ cls: "vc-rc-ro-stat" });
			c.style.setProperty("display", "inline-flex", "important");
			c.style.setProperty("align-items", "baseline", "important");
			c.style.setProperty("gap", "4px");
			c.style.setProperty("padding", "3px 9px");
			c.style.setProperty("border-radius", "999px", "important");
			c.style.setProperty("background", "var(--background-primary)", "important");
			c.style.setProperty("border", "1px solid var(--background-modifier-border)", "important");
			if (tip) c.setAttribute("title", tip);
			const l = c.createSpan({ text: label });
			l.style.setProperty("font-size", "10px", "important");
			l.style.setProperty("color", "var(--text-faint)", "important");
			const v = c.createSpan({ text: value });
			v.style.setProperty("font-size", "11px", "important");
			v.style.setProperty("font-weight", "700", "important");
			v.style.setProperty("color", "var(--text-normal)", "important");
			v.style.setProperty("font-variant-numeric", "tabular-nums", "important");
		};
		chip("总时长", fmtDuration(totalSecs), "本插件阅读会话累计时长（失焦 / 弹窗 / 空闲超时即暂停）");
		chip("次数", String(totalSessions), "有效会话次数（≥5 秒才算一次）");
		chip("覆盖", `${covered} 篇`);
		if (lastTs > 0) chip("最后阅读", new Date(lastTs).toLocaleDateString());
	}

	/** 底部筛选器（仅侧边栏底部小 Toggle）。 */
	// ---- 工具 ----
	/**
	 * 把某本的计划日期推到「今天起 N 天」。
	 * 用「今天 + N」而不是「原计划日 + N」：逾期很久的书 +7 天仍会落在过去，等于没延期。
	 */
	private async postpone(it: CalItem, days: number): Promise<void> {
		const d = new Date();
		d.setDate(d.getDate() + days);
		const key = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
		try {
			await this.app.fileManager.processFrontMatter(it.file, (fm) => {
				(fm as Record<string, unknown>)[READING_PLAN_FIELD] = key;
			});
			// 触发联动：本视图与其它视图（书架 / 阅读画像）都会监听该事件刷新
			this.app.workspace.trigger("vc:note-props-changed" as any);
			new Notice(`已把计划日期改到 ${key}`);
		} catch (e) {
			new Notice(`延期失败：${e instanceof Error ? e.message : String(e)}`);
		}
	}

	/** 直接把某本标记为已读（走统一入口，自动补齐已读日期等受管字段）。 */
	private async markDone(it: CalItem): Promise<void> {
		try {
			await setReadingStatus(this.app, it.file, "已读");
			this.app.workspace.trigger("vc:note-props-changed" as any);
			new Notice(`已标记《${it.file.basename}》为已读`);
		} catch (e) {
			new Notice(`标记已读失败：${e instanceof Error ? e.message : String(e)}`);
		}
	}

	private lastAddedDateKey(): string | null {
		let max = "";
		// 仅统计真实添加日；以「已读日期」兜底进入的项不代表「添加」，避免污染「X 天前添加」提示
		for (const it of this.items) if (!it.viaDone && it.dateKey > max) max = it.dateKey;
		return max || null;
	}
	private daysFromToday(dateKey: string): number {
		if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return 0;
		const a = new Date(dateKey + "T00:00:00");
		const b = new Date(todayDateKey() + "T00:00:00");
		return Math.round((b.getTime() - a.getTime()) / 86400000);
	}

	// ==================== 阅读明细 · 显式计时器（2026-11-18） ====================

	/** 当前激活的 Markdown 文件（计时卡「当前文档」明细区数据源）。 */
	private currentDocFile(): TFile | null {
		const p = this.currentDocPath;
		if (!p) return null;
		const f = this.app.vault.getAbstractFileByPath(p);
		return f instanceof TFile ? f : null;
	}

	/** 当前文档 frontmatter 里的阅读明细数组。 */
	private currentDocLog(): ReturnType<typeof parseReadingLog> {
		const f = this.currentDocFile();
		if (!f) return [];
		const fm = this.app.metadataCache.getFileCache(f)?.frontmatter as Record<string, unknown> | undefined;
		return parseReadingLog(fm?.[READING_LOG_FIELD]);
	}

	/** 渲染计时卡（大按钮 + 实时时钟 + 当前文档明细 + 收起态摘要）。 */
	private renderReadTimerCard(root: HTMLElement): void {
		const st = this.readTimer;
		const collapsed = this.readTimerCollapsed;
		const content = document.createElement("div");
		content.addClass("vc-rt-body");
		// 必须在 buildCard 之前填充：buildCard 遇到空 content 会替换成「暂无数据」占位。
		// 收起态放一个 CSS 隐藏的空 span 占位，卡体整行由 `.vc-rt-card.is-collapsed` 收掉。
		if (!collapsed) this.buildReadTimerBody(content);
		else content.createSpan({ cls: "vc-rt-collapsed", attr: { "aria-hidden": "true" } });
		const card = buildCard({
			icon: "timer",
			// 收起态标题也缩短，给状态摘要让位（只留一行）。
			title: collapsed ? "阅读计时" : "阅读计时 · 当前文档",
			content,
			cls: collapsed ? "vc-rt-card is-collapsed" : "vc-rt-card",
		});
		card.setAttribute("data-rt-state", st.status);

		let toggle: HTMLButtonElement | null = null;
		const head = card.querySelector(".vc-card-head") as HTMLElement | null;
		if (head) {
			toggle = document.createElement("button");
			toggle.className = "clickable-icon vc-rt-toggle";
			setIcon(toggle, collapsed ? "chevron-down" : "chevron-up");
			toggle.setAttribute("aria-label", collapsed ? "展开阅读计时" : "收起阅读计时");
			toggle.title = collapsed ? "展开阅读计时" : "收起阅读计时";
			toggle.addEventListener("click", (e) => {
				e.stopPropagation();
				this.readTimerCollapsed = !this.readTimerCollapsed;
				this.persistCollapse();
				this.doRender();
			});
			head.appendChild(toggle);
		}

		// 摘要常显，信息不丢；收起态把它并进标题行（卡体整行隐藏），从三行压到一行。
		const summary = document.createElement("div");
		summary.className = collapsed ? "vc-rt-summary is-inline" : "vc-rt-summary";
		const doc = this.currentDocFile();
		const stateLabel = st.status === "running" ? "计时中" : st.status === "paused" ? "已暂停" : "未开始";
		summary.setText(
			`${stateLabel} · ${formatClock(elapsedSecs(st, Date.now()))} · ${doc ? doc.basename : "未打开笔记"}`,
		);
		if (collapsed && head) head.insertBefore(summary, toggle);
		else card.insertBefore(summary, card.querySelector(".vc-card-body"));

		root.appendChild(card);
	}

	/** 构建计时卡展开态内容（按钮 / 时钟 / 明细列表）。 */
	private buildReadTimerBody(host: HTMLElement): void {
		host.empty();
		const st = this.readTimer;

		// 实时时钟 + 状态徽标
		const clockRow = host.createDiv({ cls: "vc-rt-clockrow" });
		const clock = clockRow.createSpan({ cls: "vc-rt-clock", text: formatClock(elapsedSecs(st, Date.now())) });
		clock.setAttribute("aria-label", "本次会话计时");
		const stateChip = clockRow.createSpan({ cls: `vc-rt-state vc-rt-state-${st.status}` });
		stateChip.setText(st.status === "running" ? "计时中" : st.status === "paused" ? "已暂停" : "未开始");

		// 三颗大按钮：开始 / 暂停·继续 / 停止（互斥态禁用，避免点了没反应）。
		const btnRow = host.createDiv({ cls: "vc-rt-btns" });
		const startBtn = btnRow.createEl("button", { cls: "vc-rt-btn vc-rt-start", text: "▶ 开始" });
		const pauseBtn = btnRow.createEl("button", { cls: "vc-rt-btn vc-rt-pause", text: "⏸ 暂停" });
		const stopBtn = btnRow.createEl("button", { cls: "vc-rt-btn vc-rt-stop", text: "⏹ 停止并记录" });
		// 主 CTA 随状态跟随「此刻最该点的按钮」，避免 disabled 的开始占着强调色。
		const primary = st.status === "running" ? pauseBtn : startBtn;
		primary.addClass("mod-cta");
		if (st.status === "running") {
			startBtn.disabled = true;
			pauseBtn.setText("⏸ 暂停");
		} else if (st.status === "paused") {
			startBtn.setText("▶ 继续");
			pauseBtn.disabled = true;
		} else {
			pauseBtn.disabled = true;
			stopBtn.disabled = true;
		}
		startBtn.addEventListener("click", () => void this.onTimerStart());
		pauseBtn.addEventListener("click", () => this.onTimerPause());
		stopBtn.addEventListener("click", () => void this.onTimerStop());

		// 防呆说明（常显，让用户知道何时会自动暂停）。
		const hint = host.createDiv({ cls: "vc-rt-hint" });
		hint.setText("空闲 5 分钟 / 切换窗口即自动暂停；单次上限 2 小时；不足 5 秒不记录。");

		// 当前文档明细区
		const doc = this.currentDocFile();
		const detail = host.createDiv({ cls: "vc-rt-detail" });
		const detailHead = detail.createDiv({ cls: "vc-rt-detail-head" });
		detailHead.setText(doc ? `《${doc.basename}》的阅读明细` : "当前未打开笔记");
		const entries = this.currentDocLog();
		if (entries.length === 0) {
			const empty = detail.createDiv({ cls: "vc-rt-detail-empty" });
			empty.setText(doc ? "尚无记录。开始计时并「停止并记录」后，这里会出现明细。" : "打开一篇笔记后显示其明细。");
			return;
		}
		const list = detail.createDiv({ cls: "vc-rt-detail-list" });
		// 明细按日期倒序，最多显 6 条（更多只提示，避免长列表挤压日历）。
		const recent = entries.slice().reverse().slice(0, 6);
		for (const e of recent) {
			const row = list.createDiv({ cls: "vc-rt-detail-row" });
			row.createSpan({ cls: "vc-rt-d-date", text: e.日期 });
			row.createSpan({ cls: "vc-rt-d-progress", text: `${e.进度}%` });
			row.createSpan({ cls: "vc-rt-d-dur", text: formatEntryDuration(e.时长秒) });
		}
		if (entries.length > 6) {
			const more = detail.createDiv({ cls: "vc-rt-detail-more" });
			more.setText(`共 ${entries.length} 条（属性「${READING_LOG_FIELD}」中可查看全部）`);
		}
	}

	/** 每秒 tick：更新时钟文本 + 防呆自动暂停（不整视图重绘）。 */
	private tickReadTimer(): void {
		if (this.closed || this.readTimer.status !== "running") return;
		const now = Date.now();
		const verdict = autoPauseCheck(this.readTimer, now, {
			idleCapMs: DEFAULT_TIMER_IDLE_MS,
			maxMs: DEFAULT_TIMER_MAX_MS,
		});
		if (verdict?.pause) {
			this.readTimer = pauseTimer(this.readTimer, now, verdict.capAtLastActivity);
			new Notice(verdict.reason);
			this.refreshReadTimerBody();
			return;
		}
		const clock = this.contentEl.querySelector<HTMLElement>(".vc-rt-clock");
		if (clock) clock.setText(formatClock(elapsedSecs(this.readTimer, now)));
		const summary = this.contentEl.querySelector<HTMLElement>(".vc-rt-summary");
		if (summary) {
			const doc = this.currentDocFile();
			summary.setText(
				`计时中 · ${formatClock(elapsedSecs(this.readTimer, now))} · ${doc ? doc.basename : "未打开笔记"}`,
			);
		}
	}

	/** 仅刷新计时卡 body（切换文档 / 自动暂停时调用，不动整视图）。 */
	private refreshReadTimerBody(): void {
		if (this.closed || this.readTimerCollapsed) return;
		const host = this.contentEl.querySelector<HTMLElement>(".vc-rt-card .vc-rt-body");
		if (host) this.buildReadTimerBody(host);
	}

	/** 开始 / 继续计时：绑定「当前激活文档」。 */
	private async onTimerStart(): Promise<void> {
		if (this.readTimer.status === "running") return;
		const doc = this.currentDocFile();
		if (!doc) {
			new Notice("请先打开一篇笔记，再开始阅读计时。");
			return;
		}
		if (this.readTimer.status === "paused" && this.readTimer.path === doc.path) {
			this.readTimer = resumeTimer(this.readTimer, Date.now());
		} else {
			this.readTimer = startTimer(this.readTimer, doc.path, Date.now());
		}
		this.refreshReadTimerBody();
	}

	/** 手动暂停（计到当前时刻）。 */
	private onTimerPause(): void {
		if (this.readTimer.status !== "running") return;
		this.readTimer = pauseTimer(this.readTimer, Date.now(), false);
		new Notice("阅读计时已暂停。点「继续」恢复，或「停止并记录」写入明细。");
		this.refreshReadTimerBody();
	}

	/** 停止并记录：写一条明细到计时绑定文档的「阅读明细」属性。 */
	private async onTimerStop(): Promise<void> {
		if (this.readTimer.status === "idle") return;
		const result = stopTimer(this.readTimer, Date.now());
		this.readTimer = result.state;
		if (result.secs < MIN_LOG_SECS) {
			new Notice(`本次仅 ${result.secs} 秒（<${MIN_LOG_SECS} 秒），未记录。`);
			this.refreshReadTimerBody();
			return;
		}
		const f = this.app.vault.getAbstractFileByPath(result.path);
		if (!(f instanceof TFile)) {
			new Notice("计时绑定的笔记已不存在，本次未记录。");
			this.refreshReadTimerBody();
			return;
		}
		// 进度取笔记当前「阅读进度」快照（0–100）。
		const fm = this.app.metadataCache.getFileCache(f)?.frontmatter as Record<string, unknown> | undefined;
		const rawProgress = fm?.["阅读进度"];
		const progress =
			typeof rawProgress === "number" && Number.isFinite(rawProgress)
				? Math.min(100, Math.max(0, rawProgress))
				: 0;
		const entry = {
			日期: formatEntryDate(result.startMs),
			进度: progress,
			时长秒: result.secs,
		};
		try {
			await this.app.fileManager.processFrontMatter(f, (front) => {
				const obj = front as Record<string, unknown>;
				const prev = parseReadingLog(obj[READING_LOG_FIELD]);
				obj[READING_LOG_FIELD] = appendReadingLog(prev, entry);
			});
			this.app.workspace.trigger("vc:note-props-changed" as any);
			new Notice(
				`已记录《${f.basename}》阅读 ${formatEntryDuration(result.secs)}（进度 ${progress}%）到属性「${READING_LOG_FIELD}」。`,
			);
		} catch (e) {
			new Notice(`写入阅读明细失败：${e instanceof Error ? e.message : String(e)}`);
		}
		// 写入触发 note-props-changed → reload → 整视图重绘，这里只兜底刷新。
		this.refreshReadTimerBody();
	}
}
