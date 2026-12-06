import { ItemView, WorkspaceLeaf, Menu, Notice, TFile, setIcon } from "obsidian";
import type VaultChangelog from "../main";
import { logError } from "../ui/error-log-panel";
import { buildCard } from "../ui/components";
import { buildEmptyState } from "../ui/empty-state";
import { iconBtn, ICON_EXPAND_ALL, ICON_COLLAPSE_ALL } from "../ui/icon-button";
import { showActionToast, hideActionToast } from "../ui/action-toast";
import { FileHistoryModal } from "../ui/file-history-modal";
import {
	getReadingStatus,
	getNoteTags,
	getNoteWordCount,
	getReadingDates,
	isOverdue,
	setReadingStatus,
	type ReadingStatus,
	type ReadingPriority,
	READING_PRIORITY_FIELD,
} from "../reading-status";
import { WORD_BUCKETS } from "../ui/word-range-dist";
import { readBlockFileSet } from "../ui/hub-overview";
import { ErrorLogPanel } from "../ui/error-log-panel";
import {
	PlanModal,
	computePlanStats,
	syncPlanCheckins,
	setActivePlan,
	deletePlan,
} from "../reading-plan";
import { todayISO, dateKey } from "../utils/date";
import { formatWordCount } from "../utils/format";
import { chronicle } from "../core/chronicle";
import { getReadingSessionService, fmtDuration } from "../core/reading-session";
import { ReadingDetailModal } from "../ui/reading-detail-modal";
import { BookListModal } from "../ui/book-list-modal";
import { applyBookshelfScope, inBookshelfScope } from "../core/bookshelf-scope";
import { buildHeaderCard } from "../ui/header-card";
import { isHeadCollapsed, setHeadCollapsed } from "../ui/head-collapse";
import { swallow } from '../core/swallow'

export const BOOKSHELF_VIEW_TYPE = "vault-changelog-bookshelf";

/** 每书架层渲染超过该数量时启用「加载更多」，避免大仓库一次性渲染数千 DOM。 */
const LAYER_PAGE = 100;

/** 书架层 = 阅读三态 + 绝版（已删除，来自变动索引）。 */
type LayerKey = "unread" | "reading" | "read" | "gone";
type ReadFilter = "all" | "未读" | "在读" | "已读" | "优先";

/**
 * 文件夹内的二级分组维度（书架细分方式，与阅读状态同类）。
 * 文件夹是骨架，维度是文件夹内的细分。none = 不细分（纯文件夹层级）。
 */
type GroupBy = "none" | "words" | "progress" | "rating" | "tags" | "priority" | "overdue" | "stalled" | "idle";

/** 久借阈值（天）：在读且借阅达到该天数仍未读完，归入「久借」。与阅读画像保持一致。 */
const STALL_DAYS = 30;

/** 久未动阈值（天）：未读/在读笔记距上次编辑 ≥ 该天数 → 标记「久未动」（沉淀太久，该整理了）。 */
const IDLE_DAYS = 90;

/**
 * 久未动判定（纯函数，便于单测）：未读/在读 且距上次编辑 ≥ IDLE_DAYS 天。
 * mtime<=0 视为时间未知，不计入；已读笔记不参与（已读完无需再催）。
 */
export function idleInfo(
	status: ReadingStatus,
	mtime: number,
	nowMs: number = Date.now(),
): { idleDays: number; idle: boolean } {
	const idleDays = mtime > 0 ? Math.floor((nowMs - mtime) / 86400000) : -1;
	return { idleDays, idle: status !== "已读" && idleDays >= IDLE_DAYS };
}

/** 距今天数：传入 YYYY-MM-DD，返回与今天相差的天数（正数=过去）。非法返回 -1。 */
function daysSinceISO(dateStr?: string): number {
	if (!dateStr) return -1;
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr).trim());
	if (!m) return -1;
	const start = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
	const now = new Date();
	const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
	return Math.floor((today.getTime() - start.getTime()) / 86400000);
}

interface BookItem {
	file: TFile;
	status: ReadingStatus;
	tags: string[];
	words: number;
	mtime: number; // 最近编辑时间戳（ms）
	/** 评分（只读用户 frontmatter `评分`，数字 1–5，缺失为 0）。 */
	rating: number;
	/** 阅读进度（只读用户 frontmatter `阅读进度`，中文档之一，缺失为 ""）。 */
	progress: string;
	/** 阅读周期日期（开始/计划/已读 + 优先级，插件维护字段）。 */
	dates: {
		start?: string;
		plan?: string;
		done?: string;
		priority?: ReadingPriority;
	};
	/** 派生：是否在读且超期（今天 > 计划日期）。 */
	overdue: boolean;
	/** 派生：是否久借（在读 且 借阅 ≥ STALL_DAYS 天仍未读完）。 */
	stalled: boolean;
	/** 派生：距上次编辑的天数（取 mtime；未知为 -1）。 */
	idleDays: number;
	/** 派生：是否久未动（未读/在读 且 距上次编辑 ≥ IDLE_DAYS 天，尚未进入已读）。 */
	idle: boolean;
	/** 正文检索摘要（异步填充，前 ~200 字，供书卡内搜索匹配；首屏渲染时可能为空）。 */
	excerptText: string;
}

/**
 * 书架式整理视图（P0 升级核心）。
 * 卡片式 UI：工具条卡 + 书架层大卡（活跃/静置/绝版）+ 卡内书卡。
 * 借阅交互（借阅=在读 / 标记已读 / 重置）通过插件写入笔记 frontmatter 的「阅读状态」字段。
 */
export class BookshelfView extends ItemView {
	plugin: VaultChangelog;
	private unsub: (() => void) | null = null;
	private readFilter: ReadFilter = "all";

	/** 有块 / 无块筛选（P1-2，2026-12-05）：all 不过滤；has 只看有高亮块；none 只看没块。 */
	private blockFilter: "all" | "has" | "none" = "all";

	/** 本次渲染的高亮块文件集合；null = 高亮块插件未装（此时不显示有块筛选，也不把所有人判成无块）。 */
	private blockFileSet: Set<string> | null = null;
	private searchText = "";
	private tagFilter: string | null = null;
	// 文件夹内的二级分组维度（文件夹是骨架，维度是书架内的细分方式）。
	private groupBy: GroupBy = "none";
	/** 在读书架是否按 优先/普通/超期 自动拆分子区；false = 合并为单一「在读书架」。 */
	private readingSplit = true;
	/** 高级筛选状态（字数区间等），始终有完整默认值防止旧 data.json 缺字段崩溃。 */
	private filters: {
		status: ReadFilter;
		tags: string[];
		folders: string[];
		wordRange: string;
		sort: string;
	} = {
		status: "all",
		tags: [],
		folders: [],
		wordRange: "all",
		sort: "name",
	};
	// 每层已展开数量（「加载更多」分页）。
	private shown = new Map<LayerKey, number>();
	/** 书架区挂载点（局部刷新目标，避免整页重绘）。 */
	private shelfBodyEl: HTMLElement | null = null;
	/** 顶部仪表盘区挂载点：其数据（未读/在读/已读、每月已读）依赖阅读状态，
	 *  标已读后必须跟着更新，故局部刷新时一并重绘（此前只在整页 render 构建 → 数字会滞留）。 */
	private dashBodyEl: HTMLElement | null = null;
	/** 浏览模式：四层书架 ↔ 已读事件流（按月列表）。切换后跨局部重绘保留。 */
	private shelfMode: "shelf" | "stream" = "shelf";
	/** 可折叠卡片的「已展开」key 集合：跨局部重绘保留展开态（否则一筛选就全部收起）。 */
	private cardOpen = new Set<string>();
	/** 书架四层（未读/在读/已读/绝版）的折叠态：true=收起。缺省用 layerDefaultOpen 推断。
	 *  与 cardOpen 分开存，避免和补充卡的「默认收起」语义互相干扰。 */
	private layerCollapsed = new Map<string, boolean>();
	/** 书架顶部「说明」长文的展开态（默认收起，省纵向空间）。 */
	private libNoteOpen = false;
	/**
	 * 已读事件流「月份展开态」的显式覆盖：key = YYYY-MM，value = 展开(true)/折叠(false)。
	 * 缺省规则：近 3 个月展开、更早的折叠（见 buildReadStream）。
	 * 用 Map 存「显式覆盖」而不是「已折叠集合」——这样新增/移除月份后默认规则仍自动生效，
	 * 不需要在一堆可能过期的 key 上做增删维护。
	 */
	private streamMonthOpen = new Map<string, boolean>();
	/**
	 * 每个文件夹的「全状态」阅读进度：Map<目录路径, {total, read}>。
	 * 每轮书架渲染时按「未读 + 在读 + 已读」重算（见 computeFolderProgress）。
	 */
	private folderProgressAll = new Map<string, { total: number; read: number }>();
	/** 搜索防抖定时器。 */
	private searchTimer: number | null = null;
	/** 视图关闭标志：防止 onClose 后异步回调（搜索/热门卡/书卡摘录）仍写入已卸载 DOM。 */
	private closed = false;

	/**
	 * 带条件打开书架（P1-2，2026-12-05）：首页「未读有块」下钻用。
	 * 只预设筛选、不改数据；插件没装时 blockFilter 会在渲染时按「不命中」处理。
	 */
	applyFilterPreset(p: { read?: "all" | "未读" | "在读" | "已读" | "优先"; hasBlock?: boolean }): void {
		if (p.read) this.readFilter = p.read;
		if (typeof p.hasBlock === "boolean") this.blockFilter = p.hasBlock ? "has" : "none";
		void this.render();
	}

	constructor(leaf: WorkspaceLeaf, plugin: VaultChangelog) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return BOOKSHELF_VIEW_TYPE;
	}
	getDisplayText(): string {
		return "仓库书架";
	}
	getIcon(): string {
		return "books";
	}

	async onOpen(): Promise<void> {
		this.closed = false;
		// 轻量订阅：store 变动只刷新书架区，不整页重绘。
		this.unsub = this.plugin.store.subscribe(() => this.refresh());
		// 属性模态框保存后主动刷新（自定义事件，避免整页 render 丢失焦点/滚动）。
		this.registerEvent(
			this.app.workspace.on("vc:note-props-changed" as any, () =>
				this.refresh(),
			),
		);
		try {
			await this.render();
		} catch (e) {
			const root =
				(this.containerEl.children[1] as HTMLElement | undefined) ??
				(this.containerEl as HTMLElement | undefined);
			if (root) {
				root.empty();
				const errEl = document.createElement("div");
				errEl.className = "vc-card";
				errEl.style.padding = "12px";
				errEl.style.color = "var(--text-error)";
				const msg = e instanceof Error ? e.message : String(e);
				const stack = e instanceof Error && e.stack ? e.stack.slice(0, 300) : "";
				errEl.textContent = "书架视图加载失败: " + msg + (stack ? "\n" + stack : "");
				root.appendChild(errEl);
			}
			logError("[bookshelf] render failed", e instanceof Error ? e.message : String(e));
		}
	}
	async onClose(): Promise<void> {
		this.closed = true;
		this.unsub?.();
		this.unsub = null;
		if (this.searchTimer !== null) {
			window.clearTimeout(this.searchTimer);
			this.searchTimer = null;
		}
		// 关闭视图时收起可能残留的反馈浮层（浮层挂在 body 上，不会随视图销毁）
		hideActionToast();
		this.shelfBodyEl = null;
		this.dashBodyEl = null;
	}

	/** 轻量刷新：仅重渲染书架区，保留工具栏/仪表盘与滚动位置。 */
	/**
	 * 失效隔离（重要）：书架里几乎所有交互（筛选 chips / 排序 / 折叠 / 模式切换…）
	 * 最终都走这里，而这里原本是一条 await 链 —— 任一步抛错都会让后续重绘永远不执行，
	 * 表现为「首屏渲染正常，但点什么都没反应」。故每一步各自 try/catch，
	 * **保证最后的 renderShelf 一定执行**，并把真实错误落到错误日志面板而不是静默吞掉。
	 */
	refresh(): void {
		if (this.closed) return;
		const shelf = this.shelfBodyEl;
		if (!shelf) return;

		let scoped: TFile[] = [];
		let layer: classifyResult;
		try {
			const allFiles = this.app.vault.getMarkdownFiles();
			scoped = applyBookshelfScope(
				allFiles,
				this.plugin.settings.bookshelf,
				this.plugin.settings.ignoreFolders,
			);
			layer = classify(this.app, scoped);
		} catch (e) {
			logError("书架：统计分类失败", errText(e));
			return;
		}

		const render = () => {
			if (this.closed) return;
			if (this.dashBodyEl) {
				try {
					if (this.shelfMode === "stream") {
						// 事件流模式：清空仪表盘，让事件流直接出现在工具栏下方
						this.dashBodyEl.empty();
					} else {
						this.renderTopRegion(this.dashBodyEl, layer, scoped);
					}
				} catch (e) {
					logError("书架：顶部仪表盘渲染失败", errText(e));
				}
			}
			try {
				this.renderShelf(shelf, layer, this.plugin.changeSource as never);
			} catch (e) {
				logError("书架：书架区渲染失败", errText(e));
			}
		};

		const asyncExtras = async (): Promise<void> => {
			if (this.closed) return;
			// 搜索态才按需填充正文摘要（M3）：避免首屏对每个文件 cachedRead 的 N 次并发读。
			if (this.searchText) {
				try {
					const allItems = [...layer.unread, ...layer.reading, ...layer.read];
					await this.fillExcerpts(allItems);
				} catch (e) {
					logError("书架：正文摘要填充失败", errText(e));
				}
			}
			render();
		};

		// ★ 非搜索态：把「必须发生的事」放到同步路径 —— 任何点击都立刻得到视觉反馈，
		//   不再依赖异步链路的成功与否；整理计划打卡作为次要事项放到之后。
		if (!this.searchText) {
			render();
			// 自动打卡：每次刷新按当前已读总数推进计划（按日期去重，无副作用）。
			// 只有「存在计划」时才需要二次重绘（打卡状态影响计划卡）；失败也不影响已完成的重绘。
			const plans = this.plugin.settings.readingPlans;
			if (Array.isArray(plans) && plans.length) {
				void syncPlanCheckins(this.plugin, layer.read.length, layer.todayRead)
					.catch((e) => {
						logError("书架：整理计划自动打卡失败", e);
						return false;
					})
					.then((changed) => {
						// 只有打卡真的推进了才二次重绘（避免每次交互重复渲染整个书架）
						if (!this.closed && changed) render();
					});
			}
			return;
		}

		// 搜索态：摘要需异步填充 → 仍走异步路径，但用 catch 兜底保证重绘一定会发生
		void syncPlanCheckins(this.plugin, layer.read.length, layer.todayRead)
			.catch((e) => logError("书架：整理计划自动打卡失败", e))
			.then(asyncExtras)
			.catch((e) => {
				logError("书架：刷新链路异常", e);
				render();
			});
		return;
	}

	/** 惰性填充书卡正文检索摘要（M3）：仅在搜索时按需触发，限并发 16 避免 IO 风暴；尊重 closed。 */
	private async fillExcerpts(items: BookItem[]): Promise<void> {
		const pending = items.filter((b) => b.excerptText === "" && b.file instanceof TFile);
		if (pending.length === 0) return;
		const CONCURRENCY = 16;
		for (let i = 0; i < pending.length; i += CONCURRENCY) {
			if (this.closed) return;
			const slice = pending.slice(i, i + CONCURRENCY);
			await Promise.all(
				slice.map((b) =>
					this.app.vault
						.cachedRead(b.file as TFile)
						.then((text) => {
							if (!text) return;
							const cleaned = text
								.replace(/^---[\s\S]*?---\s*/m, "")
								.replace(/\s+/g, " ")
								.trim();
							b.excerptText = cleaned.length > 200 ? cleaned.slice(0, 200) : cleaned;
						})
						.catch(() => {
							b.excerptText = "";
						}),
				),
			);
			if (i + CONCURRENCY < pending.length) {
				await new Promise((r) => setTimeout(r, 0));
			}
		}
	}

	private async render(): Promise<void> {
		const root = this.containerEl.children[1] as HTMLElement;
		root.empty();
		root.addClass("vc-bookshelf-root");
		// 有块 / 无块筛选的数据源：一次性取高亮块文件集合，本轮渲染内所有筛选共用（P1-2）
		this.blockFileSet = readBlockFileSet(this.app);
		// 笔记整理：直接读全库 markdown 笔记（不依赖变动索引）。
		const allFiles = this.app.vault.getMarkdownFiles();
		// 书架范围：按设置的 include/exclude 裁剪，书架与全部统计共用同一份范围。
		const scoped = applyBookshelfScope(
			allFiles,
			this.plugin.settings.bookshelf,
			this.plugin.settings.ignoreFolders,
		);
		const layer = classify(this.app, scoped);

		// 绝版层（已删除笔记）来自变动索引 deleted 列表，作为补充。
		const src = this.plugin.changeSource;
		let goneItems: BookItem[] = [];
		if (src?.getAllEntries) {
			try {
				const entries = await src.getAllEntries();
				const livePaths = new Set(allFiles.map((f) => f.path));
				for (const e of entries) {
					if (
						e.deleted &&
						!livePaths.has(e.path) &&
						inBookshelfScope(
							e.path,
							this.plugin.settings.bookshelf,
							this.plugin.settings.ignoreFolders,
						)
					) {
						const af = this.app.vault.getAbstractFileByPath(e.path);
						if (af instanceof TFile) {
							goneItems.push(makeBookItem(this.app, af, "未读"));
						} else {
							// 已删除且不在库里：用占位路径构造（只读展示）
							goneItems.push(makeGoneItem(e.path));
						}
					}
				}
			} catch (e) {
			  /* 变动索引不可用时绝版层为空，不影响整理 */
			  swallow('views/bookshelf-view:silent', e)
			}
		}
		layer.gone = goneItems;

		root.appendChild(this.buildToolbar(layer));

		// 顶部仪表盘区挂载点（局部刷新时整块重绘：数据依赖阅读状态）。
		const dash = document.createElement("div");
		dash.className = "vc-bs-dash-body";
		this.dashBodyEl = dash;
		root.appendChild(dash);

		// 书架区挂载点：搜索/筛选/维度/折叠等交互只重渲染此容器，不整页重建。
		const shelf = document.createElement("div");
		shelf.className = "vc-bs-shelf-body";
		this.shelfBodyEl = shelf;
		root.appendChild(shelf);

		// 事件流模式：顶部仪表盘整块留空 —— 否则事件流被挤到仪表盘下方，
		// 用户点完按钮看不到任何变化，会以为「按钮没意义」。
		if (this.shelfMode !== "stream") this.renderTopRegion(dash, layer, scoped);
		this.renderShelf(shelf, layer, src);
	}

	/**
	 * 顶部仪表盘区（工具栏之下、书架之上）。
	 * 顺序：我的借阅（逾期预警）→ 整理概览 → 阅读完成度 → 每月已读 → 补充卡（默认折叠）。
	 * 该区在局部刷新时整块重绘：未读/在读/已读与每月已读都依赖阅读状态，标已读后必须立刻反映。
	 */
	private renderTopRegion(el: HTMLElement, layer: classifyResult, allFiles: TFile[]): void {
		el.empty();
		// ★ 下一步该做什么：把散落在各卡的信号聚合成「排好优先级、可点击执行」的下一步，
		//   放最顶部——用户一进来先看到"该干嘛"，而不是先被一堆统计卡淹没。
		el.appendChild(this.buildNextActionsCard(layer, allFiles));
		// ★ 我的借阅：逾期预警常驻顶部强提示
		el.appendChild(this.buildBorrowActionCard(layer));
		// ★ 整理概览：数据卡片统计 + 行动建议
		el.appendChild(this.buildTopDashboard(layer));
		// ★ 阅读完成度（未读/在读/已读三段分布）+ 每月已读：P1 从书架底部上移到顶部
		el.appendChild(this.buildReadProgressDashboard(layer));
		el.appendChild(this.buildReadCountDashboard(layer));
		el.appendChild(this.buildMonthlyReadDashboard(layer));
		// ★ 图书馆「缺失能力」补充卡（待整理队列 / 借阅历史时间线 / 热门高频，默认折叠）
		el.appendChild(this.buildQueueCard(layer, allFiles));
		el.appendChild(this.buildBorrowHistoryCard(allFiles));
		el.appendChild(this.buildHotCard());
	}

	/** 只重渲染书架区（四层 + 底部仪表盘），保留工具栏/顶部仪表盘与滚动位置。 */
	private renderShelf(shelf: HTMLElement, layer: classifyResult, src: VaultChangelog["changeSource"]): void {
		// 保留滚动位置（局部刷新前记录）。
		const scroller = this.containerEl.querySelector(".view-content") as HTMLElement | null;
		const prevScroll = scroller ? scroller.scrollTop : 0;

		shelf.empty();

		// 先计算筛选命中（供「已筛选 X ✕」回显条与空态共用）
		const allBooks = [...layer.unread, ...layer.reading, ...layer.read, ...layer.gone];
		const matched = allBooks.filter((b) => this.matchFilter(b)).length;

		// 分组头的「X/Y 已读」必须用**全状态**分母（未读 + 在读 + 已读，不含绝版）：
		// 四层书架各自都是单一状态，若按「层内数据」聚合，分子在未读/在读层恒为 0、
		// 在已读层恒等于总数 —— 进度永远是 0% 或 100%，等于没有信息。
		this.folderProgressAll = this.computeFolderProgress([
			...layer.unread,
			...layer.reading,
			...layer.read,
		]);
		const filterActive =
			this.readFilter !== "all" ||
			this.blockFilter !== "all" ||
			!!this.tagFilter ||
			this.filters.wordRange !== "all" ||
			!!this.searchText;

		try {
			// ★ 已筛选回显条：筛选激活时显示命中篇数 + 一键清除（每次刷新实时反映）
			const filterBar = this.buildFilterBar(matched, filterActive);
			if (filterBar) shelf.appendChild(filterBar);

			// ★ 事件流模式：主体替换为「按月已读列表」，点击任一条打开阅读详情
			if (this.shelfMode === "stream") {
				shelf.appendChild(this.buildReadStream(layer));
				return;
			}

			// ★ B-5 统一叙事：书架 = 全 vault 笔记的图书馆视图（长说明默认收起，省纵向空间）
			shelf.appendChild(this.buildLibNote());

			// ★ 整理计划卡片区：放在书架层之上、单独拆出（仪表盘之下）
			shelf.appendChild(this.buildPlanCard(layer.read.length, layer.todayRead));

			// 筛选后全库无匹配时，给出统一提示（避免用户误以为插件异常）
			if (filterActive && matched === 0) {
				shelf.appendChild(
					buildEmptyState({
						icon: "filter-x",
						text: "没有符合当前筛选条件的笔记",
						sub: "试着放宽筛选或清除全部筛选。",
						action: {
							label: "清除全部筛选",
							primary: true,
							onClick: () => this.clearAllFilters(),
						},
					}),
				);
			}

			shelf.appendChild(
				this.buildLayer("unread", "library", "未读书架", "还没整理的笔记", layer.unread, src, "unread"),
			);
			if (this.readingSplit) {
				shelf.appendChild(this.buildReadingLayers(layer.reading, src));
			} else {
				shelf.appendChild(
					this.buildLayer("reading", "book-open", "在读书架", "借阅中的全部笔记（未拆分）", layer.reading, src, "reading"),
				);
			}
			shelf.appendChild(
				this.buildLayer("read", "check-circle", "已读书架", "已整理完成", layer.read, src, "read"),
			);
			shelf.appendChild(
				this.buildLayer("gone", "archive", "绝版书架", "已删除", layer.gone, src, "gone"),
			);
			// 阅读完成度 / 每月已读已上移到顶部仪表盘区（renderTopRegion）。
		} catch (e) {
			const errEl = document.createElement("div");
			errEl.className = "vc-card";
			errEl.style.padding = "12px";
			errEl.style.color = "var(--text-error)";
			errEl.textContent = `书架渲染异常: ${e instanceof Error ? e.message : String(e)}`;
			shelf.appendChild(errEl);
		}

		// 恢复滚动位置。
		if (scroller) scroller.scrollTop = prevScroll;
	}

	/**
	 * 顶部工具条 → 视图头部卡（2026-11-02 第二批）。
	 *
	 * 改造前：`.vc-card.vc-toolbar` 里平铺三行裸控件（模式切换 / 搜索+胶囊+两颗按钮 /
	 * 可展开的标签·维度面板），头部吃掉 ~150px 且**没有标题**，用户反馈"书架头部太长"。
	 * 现在：`buildHeaderCard` 给标题 + 一行概要 + 收起，收起后头部只剩 ~32px；
	 * 内部控件原样搬进卡体（旧类名与旧 CSS 全部沿用，只换外层容器）。
	 */
	private buildToolbar(layer: classifyResult): HTMLElement {
		// 先用临时容器拼内部控件（原代码一行不用改），函数末尾整体搬进卡体。
		const wrap = document.createElement("div");
		wrap.className = "vc-bs-toolbar-inner";
		wrap.style.cssText = "display: flex; flex-direction: column; gap: 6px; min-width: 0;";

		// ★ 浏览模式切换：书架（四层）↔ 已读事件流（按月列表）
		// 单独一行挂在 wrap（flex column）下，不塞进 row1 —— 避免被既有动作区挤裁掉。
		const modeRow = document.createElement("div");
		modeRow.className = "vc-bs-mode-row";
		modeRow.style.cssText = "display:flex;align-items:center;gap:8px;flex-shrink:0;";
		const mkModeBtn = (mode: "shelf" | "stream", icon: string, label: string) => {
			const b = document.createElement("button");
			b.className = "vc-bs-mode-btn" + (this.shelfMode === mode ? " is-active" : "");
			// 2026-12-05 V6a：原有实现把 emoji 拼进 textContent（📚/🌊），改成线性图标 + 文字标签。
			// 图标单独一层 span，切换态只加 is-active，不动 DOM 结构，避免 setIcon 吞文字（V4 血案）。
			const ic = document.createElement("span");
			ic.className = "vc-bs-mode-ico";
			setIcon(ic, icon);
			const tx = document.createElement("span");
			tx.className = "vc-bs-mode-label";
			tx.textContent = label;
			b.append(ic, tx);
			b.setAttribute("aria-label", label);
			b.title =
				mode === "shelf"
					? "四层书架：按阅读状态浏览"
					: "已读事件流：按月浏览读完的笔记，点击查看阅读详情";
			b.addEventListener("click", () => {
				if (this.shelfMode === mode) return;
				this.shelfMode = mode;
				// 乐观更新选中态：refresh 不一定重建工具栏，否则点了会毫无反馈
				Array.from(modeRow.children).forEach((c) =>
					c.classList.remove("is-active"),
				);
				b.classList.add("is-active");
				this.refresh();
				// 切换后回到顶部：事件流在工具栏正下方，滚动位置留在下方会看不到变化
				const scroller = this.containerEl.querySelector(".view-content") as HTMLElement | null;
				if (scroller) scroller.scrollTop = 0;
			});
			return b;
		};
		modeRow.appendChild(mkModeBtn("shelf", "library", "书架"));
		modeRow.appendChild(mkModeBtn("stream", "waves", "已读事件流"));
		wrap.appendChild(modeRow);

		// 第一行：搜索框 + 阅读状态 chips（紧凑一行）
		const row1 = document.createElement("div");
		row1.className = "vc-bs-toolbar-row";

		const search = document.createElement("input");
		search.type = "text";
		search.placeholder = "搜索笔记…";
		search.value = this.searchText;
		search.className = "vc-bs-search";
		search.style.cssText =
			"flex: 1 1 220px; min-width: 140px; max-width: 340px;" +
			"padding: 0 10px; border-radius: 8px !important;" +
			"border: 1px solid var(--background-modifier-border) !important;" +
			"background: var(--background-primary) !important;" +
			"font-size: 12.5px !important; height: 30px; box-sizing: border-box;";
		search.addEventListener("input", () => {
			if (this.searchTimer) window.clearTimeout(this.searchTimer);
			this.searchTimer = window.setTimeout(() => {
				this.searchText = search.value.trim().toLowerCase();
				this.refresh();
			}, 250);
		});
		row1.appendChild(search);

		const chips = document.createElement("div");
		chips.className = "vc-bs-chips";
		const priorityCount = [...layer.unread, ...layer.reading, ...layer.read].filter(
			(b) => b.dates.priority === "优先",
		).length;
		const filters: ReadFilter[] = ["all", "未读", "在读", "已读", "优先"];
		const labels: Record<ReadFilter, string> = {
			all: "全部",
			未读: `未读 ${layer.unread.length}`,
			在读: `在读 ${layer.reading.length}`,
			已读: `已读 ${layer.read.length}`,
			优先: `优先 ${priorityCount}`,
		};
		for (const f of filters) {
			const chip = document.createElement("button");
			chip.className =
				"vc-bs-chip" + (this.readFilter === f ? " is-active" : "");
			if (f === "优先") chip.classList.add("vc-bs-chip-priority");
			chip.textContent = labels[f];
			chip.addEventListener("click", () => {
				this.readFilter = f;
				this.refresh();
			});
			chips.appendChild(chip);
		}
		// 有块 / 无块（P1-2）：只在装了高亮块插件时出现；再点一次回到「全部」
		if (this.blockFileSet) {
			const withBlock = [...layer.unread, ...layer.reading, ...layer.read].filter((b) =>
				this.blockFileSet!.has(b.file.path),
			).length;
			const blockChips: Array<["has" | "none", string]> = [
				["has", `有块 ${withBlock}`],
				["none", `无块 ${layer.unread.length + layer.reading.length + layer.read.length - withBlock}`],
			];
			for (const [key, label] of blockChips) {
				const chip = document.createElement("button");
				chip.className = "vc-bs-chip" + (this.blockFilter === key ? " is-active" : "");
				chip.textContent = label;
				chip.title = key === "has" ? "只看划过高亮块的笔记" : "只看还没有高亮块的笔记";
				chip.addEventListener("click", () => {
					this.blockFilter = this.blockFilter === key ? "all" : key;
					this.refresh();
				});
				chips.appendChild(chip);
			}
		}
		row1.appendChild(chips);

		// 动作收敛（BH-08 + 2026-11-02 头部卡片化）：
		// 原来这里一排「排序 ▾ + 更多 ▾」两颗带框按钮；头部卡自己已经带了「刷新 / 收起 / ⋯」，
		// 再留两个入口就是同一件事有两个门（用户反复抱怨的那条）。
		// 现在卡片头只留「刷新 / 收起 / ⋯」，排序与折叠全部进 ⋯。
		const sortOpts: [string, string][] = [
			["name", "书名"],
			["start", "借阅日期"],
			["words", "字数"],
		];

		const foldAll = (): void => {
			const bodies = this.containerEl.querySelectorAll(
				".vc-bs-shelf-body .vc-bs-folder-body",
			) as NodeListOf<HTMLElement>;
			const allCollapsed = Array.from(bodies).every((b) =>
				b.classList.contains("is-collapsed"),
			);
			bodies.forEach((body) => {
				body.classList.toggle("is-collapsed", !allCollapsed);
			});
			this.containerEl
				.querySelectorAll(".vc-bs-shelf-body .vc-bs-folder-toggle")
				.forEach((t) => {
					(t as HTMLElement).textContent = allCollapsed ? "▼" : "▶";
				});
		};

		// 排序 / 折叠全部 / 错误日志 → 统一进头部卡的「⋯」（见函数末尾 more 数组）。
		const logCount = (window as any).__vcErrorLogCount ?? 0;

		wrap.appendChild(row1);

		// 第二行（可折叠）：标签筛选（嵌套树）+ 维度切换
		const row2 = document.createElement("div");
		row2.className = "vc-bs-toolbar-advanced is-collapsed";

		// 按当前 tagFilter 决定：已选 → 显示「清除」；未选 → 显示嵌套标签树（顶级可展开子集）
		if (this.tagFilter) {
			const clear = document.createElement("button");
			clear.className = "vc-bs-tag-clear";
			clear.textContent = `#${this.tagFilter} ✕`;
			clear.addEventListener("click", () => {
				this.tagFilter = null;
				this.refresh();
			});
			row2.appendChild(clear);
		} else {
			const allTags = collectAllTags(layer);
			const rawTree = buildTagTree(allTags);
			// 忽略标签：完全剔除这些根（如 高亮块），使文档标签与高亮块标签分开
			const ignore = new Set(
				(this.plugin.settings.tagTreeIgnoreTags ?? []).map((s: string) => s.trim()).filter(Boolean),
			);
			const filtered = ignore.size ? rawTree.filter((r) => !ignore.has(r.name)) : rawTree;
			// 专属命名空间根跳过、从二级展示（如 关键词 → 顶层直接显示领域/子值）
			const skip = new Set(
				(this.plugin.settings.tagTreeSkipRoots ?? []).map((s: string) => s.trim()).filter(Boolean),
			);
			const cap = (this.plugin.settings.tagTreeBranchCap ?? 50) > 0 ? (this.plugin.settings.tagTreeBranchCap ?? 50) : 50;
			let top = filtered;
			if (skip.size) {
				const out: TagNode[] = [];
				for (const r of filtered) {
					if (skip.has(r.name) && r.children.size > 0) out.push(...Array.from(r.children.values()));
					else out.push(r);
				}
				top = out;
			}
			if (top.length) {
				const tagTree = document.createElement("div");
				tagTree.className = "vc-bs-tagtree";
				const renderTagNode = (node: TagNode, depth: number): HTMLElement => {
					const wrap = document.createElement("div");
					wrap.className = "vc-bs-tagnode" + (depth > 0 ? " is-child" : "");
					const chip = document.createElement("button");
					chip.className = "vc-bs-tag-chip" + (depth > 0 ? " is-child" : "");
					chip.textContent = (depth === 0 ? "#" : "") + node.name;
					chip.title = "#" + node.full;
					chip.addEventListener("click", () => {
						this.tagFilter = node.full;
						this.refresh();
					});
					wrap.appendChild(chip);
					if (node.children.size > 0) {
						const kids = document.createElement("div");
						kids.className = "vc-bs-tag-kids";
						const big = node.children.size > cap;
						if (big) kids.style.display = "none";
						Array.from(node.children.values())
							.sort((a, b) => a.name.localeCompare(b.name))
							.forEach((c) => kids.appendChild(renderTagNode(c, depth + 1)));
						const caret = document.createElement("span");
						caret.className = "vc-bs-tag-caret";
						caret.textContent = big ? "▸" : "▾";
						caret.style.cursor = "pointer";
						caret.style.userSelect = "none";
						caret.addEventListener("click", (e) => {
							e.stopPropagation();
							const hidden = kids.style.display === "none";
							kids.style.display = hidden ? "" : "none";
							caret.textContent = hidden ? "▾" : "▸";
						});
						wrap.appendChild(caret);
						wrap.appendChild(kids);
					}
					return wrap;
				};
				top.forEach((n) => tagTree.appendChild(renderTagNode(n, 0)));
				row2.appendChild(tagTree);
			}
		}

		// 分块：标签筛选（卡片式）
		const tagBlock = document.createElement("div");
		tagBlock.className = "vc-card vc-bs-filter-card vc-bs-filter-block";
		const tagHead = document.createElement("div");
		tagHead.className = "vc-bs-filter-head";
		tagHead.textContent = "标签筛选";
		tagBlock.appendChild(tagHead);
		// 若已选标签，row2 内是 clear 按钮，直接放；否则放嵌套标签树
		if (!this.tagFilter && row2.querySelector(".vc-bs-tagtree")) {
			const tt = row2.querySelector(".vc-bs-tagtree") as HTMLElement;
			tt.remove();
			tagBlock.appendChild(tt);
		} else if (this.tagFilter) {
			const cl = row2.querySelector(".vc-bs-tag-clear") as HTMLElement;
			if (cl) { cl.remove(); tagBlock.appendChild(cl); }
		}

		// 分块：字数区间筛选（卡片式）
		const wordBlock = document.createElement("div");
		wordBlock.className = "vc-card vc-bs-filter-card vc-bs-filter-block";
		const wordHead = document.createElement("div");
		wordHead.className = "vc-bs-filter-head";
		wordHead.textContent = "字数区间";
		wordBlock.appendChild(wordHead);
		const wordChips = document.createElement("div");
		wordChips.className = "vc-bs-word-chips";
		for (const b of WORD_BUCKETS) {
			const wc = document.createElement("button");
			wc.className = "vc-bs-word-chip" + (this.filters.wordRange === b.key ? " is-active" : "");
			wc.textContent = b.label;
			wc.addEventListener("click", () => {
				this.filters.wordRange = this.filters.wordRange === b.key ? "all" : b.key;
				this.refresh();
			});
			wordChips.appendChild(wc);
		}
		wordBlock.appendChild(wordChips);

		// 分块：书架内分组（卡片式）
		const groupBlock = document.createElement("div");
		groupBlock.className = "vc-card vc-bs-filter-card vc-bs-filter-block";
		const groupHead = document.createElement("div");
		groupHead.className = "vc-bs-filter-head";
		groupHead.textContent = "书架内分组";
		groupBlock.appendChild(groupHead);
		const groups = document.createElement("div");
		groups.className = "vc-bs-groups";
		const groupDefs: [GroupBy, string][] = [
			["none", "不分组"],
			["words", "字数"],
			["progress", "进度"],
			["rating", "评分"],
			["tags", "标签"],
			["priority", "优先级"],
			["overdue", "超期"],
			["stalled", "久借"],
			["idle", "久未动"],
		];
		for (const [g, label] of groupDefs) {
			const btn = document.createElement("button");
			btn.className =
				"vc-bs-group-btn" + (this.groupBy === g ? " is-active" : "");
			btn.textContent = label;
			btn.addEventListener("click", () => {
				this.groupBy = g;
				this.refresh();
			});
			groups.appendChild(btn);
		}
		groupBlock.appendChild(groups);

		// 分块：在读展示方式（拆分 / 合并）
		const splitBlock = document.createElement("div");
		splitBlock.className = "vc-card vc-bs-filter-card vc-bs-filter-block";
		const splitHead = document.createElement("div");
		splitHead.className = "vc-bs-filter-head";
		splitHead.textContent = "在读展示";
		splitBlock.appendChild(splitHead);
		const splitBtns = document.createElement("div");
		splitBtns.className = "vc-bs-groups";
		const splitDefs: [boolean, string][] = [
			[true, "拆分(优先/普通/超期)"],
			[false, "合并(全部在读)"],
		];
		for (const [val, label] of splitDefs) {
			const btn = document.createElement("button");
			btn.className =
				"vc-bs-group-btn" + (this.readingSplit === val ? " is-active" : "");
			btn.textContent = label;
			btn.addEventListener("click", () => {
				this.readingSplit = val;
				this.refresh();
			});
			splitBtns.appendChild(btn);
		}
		splitBlock.appendChild(splitBtns);

		// 分块：清除全部（卡片式）
		const resetBlock = document.createElement("div");
		resetBlock.className = "vc-card vc-bs-filter-card vc-bs-filter-block";
		const resetHead = document.createElement("div");
		resetHead.className = "vc-bs-filter-head";
		resetHead.textContent = "重置";
		resetBlock.appendChild(resetHead);
		const clearAll = document.createElement("button");
		clearAll.className = "vc-bs-clear-all";
		clearAll.textContent = "清除全部筛选";
		clearAll.addEventListener("click", () => {
			this.filters = { status: "all", tags: [], folders: [], wordRange: "all", sort: "name" };
			this.tagFilter = null;
			this.groupBy = "none";
			this.searchText = "";
			const sb = this.containerEl.querySelector(".vc-bs-search") as HTMLInputElement | null;
			if (sb) sb.value = "";
			this.refresh();
		});
		resetBlock.appendChild(clearAll);

		// 卡片面板：把四个分块收进一个卡片列表容器
		const advCard = document.createElement("div");
		advCard.className = "vc-bs-adv-card";
		advCard.appendChild(tagBlock);
		advCard.appendChild(wordBlock);
		advCard.appendChild(groupBlock);
		advCard.appendChild(splitBlock);
		advCard.appendChild(resetBlock);

		row2.empty();
		row2.appendChild(advCard);

		// 折叠 toggle
		const advToggle = document.createElement("button");
		advToggle.className = "vc-bs-adv-toggle";
		advToggle.textContent = "▸ 筛选与分组";
		advToggle.addEventListener("click", () => {
			const collapsed = row2.classList.toggle("is-collapsed");
			advToggle.textContent = collapsed
				? "▸ 筛选与分组"
				: "▾ 筛选与分组";
		});

		wrap.appendChild(advToggle);
		wrap.appendChild(row2);

		// ── 卡片头（标题 + 概要 + 刷新 / 收起 / ⋯）──
		const filterOn =
			this.readFilter !== "all" || !!this.tagFilter || this.filters.wordRange !== "all" || !!this.searchText;
		const sumParts = [
			`未读 ${layer.unread.length}`,
			`在读 ${layer.reading.length}`,
			`已读 ${layer.read.length}`,
		];
		if (priorityCount) sumParts.push(`优先 ${priorityCount}`);
		if (layer.gone.length) sumParts.push(`绝版 ${layer.gone.length}`);
		if (filterOn) sumParts.push("已筛选");

		const holder = document.createElement("div");
		const card = buildHeaderCard(holder, {
			cls: "vc-bs-headcard",
			icon: "library",
			title: "书架",
			summary: {
				text: sumParts.join(" · "),
				title: "未读 / 在读 / 已读 = 当前范围内的篇数；「绝版」来自变动索引里的已删除笔记",
			},
			buttons: [
				{ icon: "refresh-cw", title: "重新整理书架（重扫全库阅读状态）", onClick: () => void this.refresh() },
			],
			more: [
				...sortOpts.map(([key, label]) => ({
					label: `排序：${label}`,
					icon: "arrow-up-down",
					group: "排序",
					checked: this.filters.sort === key,
					onClick: () => {
						this.filters.sort = key;
						this.refresh();
					},
				})),
				{
					label: "展开 / 折叠全部文件夹",
					icon: "chevrons-up-down",
					group: "书架",
					onClick: foldAll,
				},
				{
					label: logCount > 0 ? `错误与运行日志（${logCount}）` : "错误与运行日志",
					icon: "scroll-text",
					group: "诊断",
					onClick: () => new ErrorLogPanel(this.app).open(),
				},
			],
			collapsed: isHeadCollapsed(this.plugin, "bookshelf"),
			onToggleCollapsed: (c) => setHeadCollapsed(this.plugin, "bookshelf", c),
			// 卡片体：内部控件整体搬进来（临时容器只是为了不改动上面三百行构建代码）
			bodyCls: "vc-bs-headbody",
			buildBody: (body) => {
				while (wrap.firstChild) body.appendChild(wrap.firstChild);
			},
		});
		return card.el;
	}

	/** 整理计划卡片区：设定目标 + 自动打卡 + 节奏建议 + 连续/中断天数（多计划切换）。 */
	private buildPlanCard(readLen: number, todayFinishCount: number): HTMLElement {
		const plans = this.plugin.settings.readingPlans;
		const wrap = document.createElement("div");
		wrap.className = "vc-bs-planzone";

		if (!plans.length) {
			const emptyBody = document.createElement("div");
			emptyBody.textContent =
				"还没有整理计划。设定一个截止日期和目标已读数量，系统会在你整理时自动打卡。";
			const newBtn = document.createElement("button");
			newBtn.className = "vc-card-action-btn";
			newBtn.textContent = "+ 新建计划";
			newBtn.addEventListener("click", () =>
				new PlanModal(this.app, this.plugin, readLen).open(),
			);
			const empty = buildCard({
				icon: "clipboard",
				title: "整理计划",
				content: emptyBody,
				actions: [newBtn],
			});
			wrap.appendChild(empty);
			return wrap;
		}

		// 多计划 chip 切换
		let active =
			plans.find((p) => p.id === this.plugin.settings.activePlanId) ?? plans[0];
		if (!plans.some((p) => p.id === this.plugin.settings.activePlanId)) {
			active = plans[0];
		}

		const today = todayISO();
		const stats = computePlanStats(active, readLen, today, todayFinishCount);

		const content = document.createElement("div");
		content.className = "vc-bs-plan-body";

		// 截止 / 剩余
		const head = document.createElement("div");
		head.className = "vc-bs-plan-head";
		const deadlineSpan = document.createElement("span");
		deadlineSpan.className = "vc-bs-plan-deadline";
		if (stats.overdue) {
			deadlineSpan.classList.add("overdue");
			deadlineSpan.textContent = `已超期 ${-stats.remainDays} 天`;
		} else if (!stats.valid) {
			deadlineSpan.textContent = `目标无效`;
		} else {
			const left = stats.remainDays === 0 ? "今天截止" : `剩 ${stats.remainDays} 天`;
			deadlineSpan.textContent = `截止 ${active.deadline} · ${left}`;
		}
		head.appendChild(deadlineSpan);
		content.appendChild(head);

		// 进度条
		const pct = Math.max(0, Math.min(200, stats.progressPct)); // UI 宽度封顶 200% 防溢出
		const barWrap = document.createElement("div");
		barWrap.className = "vc-bs-plan-bar" + (stats.overdue ? " overdue" : "");
		const fill = document.createElement("div");
		fill.className = "vc-bs-plan-bar-fill";
		fill.style.width = Math.min(100, pct) + "%";
		barWrap.appendChild(fill);
		content.appendChild(barWrap);
		const pctText = document.createElement("div");
		pctText.className = "vc-bs-plan-pct";
		pctText.textContent = `${stats.done}/${active.targetCount} 本（${stats.progressPct.toFixed(0)}%${stats.overDone ? " · 已超额" : ""}）`;
		content.appendChild(pctText);
		// 已完成日均（已读速度参考）：done ÷ 已用天数
		const eff = document.createElement("div");
		eff.className = "vc-bs-plan-pct";
		eff.append(
			"⚡ 已完成日均 ",
			createEl("b", { text: stats.donePerDay.toFixed(2) }),
			` 本（已用 ${stats.doneDays} 天）`,
		);
		content.appendChild(eff);

		// 节奏建议
		const tip = document.createElement("div");
		tip.className = "vc-bs-plan-tip";
		if (stats.valid && !stats.overDone && stats.needPerDay > 0) {
			tip.append(
				"每天需要整理 ",
				createEl("b", { text: String(stats.needPerDay) }),
				" 本",
			);
			if (stats.todayChecked) {
				tip.append(" · 今日已打卡");
			} else if (stats.todayNeedMore > 0) {
				tip.append(" · 今日还需 ", createEl("b", { text: String(stats.todayNeedMore) }), " 本");
			} else {
				tip.append(" · 今日进度已达标");
			}
		} else if (stats.overDone) {
			tip.textContent = `目标已达成，继续保持节奏。`;
		} else if (!stats.valid) {
			tip.textContent = `请编辑计划，设置有效的截止日期和目标数量。`;
		}
		content.appendChild(tip);

		// 打卡日历（7 列网格）
		const cal = document.createElement("div");
		cal.className = "vc-bs-plan-cal";
		const set = new Set(active.checkins);
		// 取最近 35 天（5 周）作为可视窗口，按周排列
		const cells: string[] = [];
		const base = new Date();
		base.setHours(0, 0, 0, 0);
		for (let i = 34; i >= 0; i--) {
			const d = new Date(base);
			d.setDate(base.getDate() - i);
			const p = (n: number) => String(n).padStart(2, "0");
			cells.push(`${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`);
		}
		for (const c of cells) {
			const cell = document.createElement("div");
			cell.className = "vc-bs-plan-cell" + (set.has(c) ? " on" : "");
			cell.title = c;
			cal.appendChild(cell);
		}
		content.appendChild(cal);

		// 连续 / 中断（互斥）
		const streakEl = document.createElement("div");
		streakEl.className = "vc-bs-plan-streak";
		if (stats.streak > 0) {
			streakEl.append("连续打卡 ", createEl("b", { text: String(stats.streak) }), " 天");
		} else if (stats.broken > 0) {
			// S3：中性词「断签」，不用睡觉 emoji 把状态语气带进数据
			streakEl.append("断签 ", createEl("b", { text: String(stats.broken) }), " 天");
		} else {
			streakEl.textContent = "";
		}
		content.appendChild(streakEl);

		// 多计划 chip
		let chipsEl: HTMLElement | null = null;
		if (plans.length > 1) {
			chipsEl = document.createElement("div");
			chipsEl.className = "vc-bs-plan-chips";
			for (const p of plans) {
				const chip = document.createElement("span");
				chip.className =
					"vc-bs-plan-chip" + (p.id === active.id ? " active" : "");
				chip.textContent = p.name;
				chip.addEventListener("click", () => {
					void setActivePlan(this.plugin, p.id).then(() => this.refresh());
				});
				chipsEl!.appendChild(chip);
			}
			content.appendChild(chipsEl);
		}

		const newBtn = document.createElement("button");
		newBtn.className = "vc-card-action-btn";
		newBtn.textContent = "+ 新建";
		newBtn.addEventListener("click", () =>
			new PlanModal(this.app, this.plugin, readLen).open(),
		);
		const mkActionIcon = (btn: HTMLButtonElement, icon: string, label: string) => {
			const ic = document.createElement("span");
			ic.className = "vc-card-action-ico";
			setIcon(ic, icon);
			const tx = document.createElement("span");
			tx.className = "vc-card-action-label";
			tx.textContent = label;
			btn.append(ic, tx);
			btn.setAttribute("aria-label", label);
		};const editBtn = document.createElement("button");
		editBtn.className = "vc-card-action-btn";
		mkActionIcon(editBtn, "pencil", "编辑");
		editBtn.addEventListener("click", () =>
			new PlanModal(this.app, this.plugin, readLen, active).open(),
		);
		const delBtn = document.createElement("button");
		delBtn.className = "vc-card-action-btn danger";
		mkActionIcon(delBtn, "trash-2", "删除");
		delBtn.addEventListener("click", () => {
			if (window.confirm(`确定删除计划「${active.name}」？打卡记录将一并清除。`)) {
				void deletePlan(this.plugin, active.id).then(() => this.refresh());
			}
		});

		const card = buildCard({
			icon: "clipboard",
			title: "整理计划 · " + active.name,
			content,
			actions: [newBtn, editBtn, delBtn],
		});
		wrap.appendChild(card);
		return wrap;
	}

	/** 书架顶部「说明」长文：默认收起为一行小字，点击展开全文（长说明可折叠）。 */
	private buildLibNote(): HTMLElement {
		const wrap = document.createElement("div");
		wrap.className = "vc-bs-libnote";
		const toggle = document.createElement("button");
		toggle.className = "vc-bs-libnote-toggle";
		const body = document.createElement("div");
		body.className = "vc-bs-libnote-body";
		body.textContent =
			"书架是全 vault 笔记的图书馆视图：未读 / 在读（借阅中）/ 已读 / 绝版四态并置，与「仓库变动」追踪的是同一批文件——变动区看它们的变化史，这里看它们的借阅与整理。";
		const apply = () => {
			toggle.textContent = (this.libNoteOpen ? "▾ " : "▸ ") + "书架说明";
			body.style.display = this.libNoteOpen ? "" : "none";
		};
		toggle.title = "展开 / 收起说明";
		toggle.addEventListener("click", () => {
			this.libNoteOpen = !this.libNoteOpen;
			apply();
		});
		apply();
		wrap.append(toggle, body);
		return wrap;
	}

	/**
	 * 给卡片加折叠开关（标题栏右侧 ▸/▾）。**默认收起**；
	 * 展开状态记在 this.cardOpen（key 稳定），局部刷新整块重绘后不丢失。
	 */
	private makeCollapsible(card: HTMLElement, key: string): HTMLElement {
		const toggle = document.createElement("span");
		toggle.className = "vc-card-collapse";
		toggle.title = "折叠 / 展开";
		const apply = (collapsed: boolean) => {
			card.classList.toggle("vc-card-collapsed", collapsed);
			toggle.textContent = collapsed ? "▸" : "▾";
		};
		apply(!this.cardOpen.has(key)); // 默认收起
		toggle.addEventListener("click", (e) => {
			e.stopPropagation();
			const nowCollapsed = !card.classList.contains("vc-card-collapsed");
			if (nowCollapsed) this.cardOpen.delete(key);
			else this.cardOpen.add(key);
			apply(nowCollapsed);
		});
		card.querySelector(".vc-card-head")?.appendChild(toggle);
		return card;
	}

	/**
	 * 已读事件流（书架的另一种浏览范式）：按「已读日期」归月列出已读笔记，
	 * 点击任意一条 → 打开该笔记的「阅读详情」模态。
	 *
	 * 与顶部「每月已读」同源：优先 已读日期，缺失时回退最近编辑时间（避免历史笔记消失）；
	 * 走同一份 matchFilter，保持「顶部统计 = 列表内容」口径一致。
	 */
	private buildReadStream(layer: classifyResult): HTMLElement {
		const wrap = document.createElement("div");
		wrap.className = "vc-bs-stream";

		const items = layer.read.filter((b) => this.matchFilter(b));

		// P0（2026-11-14）：三处共用 readEventDate，避免各算一遍导致数字打架。

		// VC-04：事件流顶部 2 张年度小卡。
		// 放在空态判断之前 —— 即使本年度 0 篇也要能看到卡，而不是被空态整块吞掉。
		const yearKey = String(new Date().getFullYear());
		const yearItems = items.filter((b) => readEventDate(b).startsWith(yearKey));
		const yearWords = yearItems.reduce((n, b) => n + (b.words || 0), 0);
				const yearCards = document.createElement("div");
		yearCards.className = "vc-bs-yearcards";
		wrap.appendChild(yearCards);
		for (const [label, val] of [
			["本年度已读", String(yearItems.length) + " 篇"],
			["本年度字数", formatWordCount(yearWords) + " 字"],
		] as Array<[string, string]>) {
			const cell = document.createElement("div");
			cell.className = "vc-bs-yearcard";
			cell.title = "口径：当前筛选下的已读事件流（与下方列表同源）；顶部「每月已读」为全库口径。";
			const lbl = document.createElement("div");
			lbl.className = "vc-bs-yearcard-lbl";
			lbl.textContent = label;
			const v = document.createElement("div");
			v.className = "vc-bs-yearcard-val";
			v.textContent = val;
			cell.appendChild(lbl);
			cell.appendChild(v);
			yearCards.appendChild(cell);
		}

		const buckets = new Map<string, Array<{ item: BookItem; date: string }>>();
		for (const item of items) {
			const date = readEventDate(item);
			if (!date) continue;
			const k = date.slice(0, 7);
			const arr = buckets.get(k) ?? [];
			arr.push({ item, date });
			buckets.set(k, arr);
		}

		if (!buckets.size) {
			// 区分两种空：真的没有已读笔记 vs 被当前筛选挡住了。
			// 后者若也显示「还没有已读笔记」会误导用户以为数据丢了。
			wrap.appendChild(
				layer.read.length > 0
					? buildEmptyState({
							icon: "filter-x",
							text: "没有符合当前筛选条件的已读笔记",
							sub: "试着放宽筛选或清除全部筛选。",
							action: {
								label: "清除全部筛选",
								primary: true,
								onClick: () => this.clearAllFilters(),
							},
						})
					: buildEmptyState({
							icon: "calendar",
							text: "还没有已读笔记",
							sub: "把笔记标为「已读」后，它们会按月份出现在这里。",
						}),
			);
			return wrap;
		}

		// 「全部」有数据的月份（新→旧）。这里**不能**套 recentMonths 的近 N 月窗口：
		// 事件流是历史浏览视图，套窗口会把 N 个月前读完的笔记静默丢掉（真 bug）。
		const months = Array.from(buckets.keys()).sort((a, b) => b.localeCompare(a));

		// 近 3 个**日历月**默认展开，更早的折叠成一行「2026-01 · 24 篇 ▸」点开即可。
		// 折叠只是省纵向空间，不隐藏数据（不像近 N 月窗口会静默丢内容）。
		// ⚠ 判定必须按日历月而非「前 N 个有数据的月份」：后者在「一年只读 1 本」时
		//   等于永不折叠，卡片化要解决的「列表变长」问题原样存在。
		const AUTO_OPEN = 3;
		const nowD = new Date();
		const floorD = new Date(nowD.getFullYear(), nowD.getMonth() - (AUTO_OPEN - 1), 1);
		const floorKey = `${floorD.getFullYear()}-${String(floorD.getMonth() + 1).padStart(2, "0")}`;
		for (const k of months) {
			const list = buckets.get(k);
			if (!list || !list.length) continue;
			list.sort((a, b) => b.date.localeCompare(a.date));

			// k 是 "YYYY-MM"，字典序比较即时间序
			const open = this.streamMonthOpen.get(k) ?? k >= floorKey;

			const sec = document.createElement("div");
			sec.className = "vc-bs-stream-month";

			// 月份头即折叠开关：div[role=button] 而非 <button>（Obsidian 给所有 button
			// 写死 height: var(--input-height)，带上「N 篇」副标会被压扁）。
			const head = document.createElement("div");
			head.className = "vc-bs-stream-head" + (open ? "" : " is-folded");
			head.setAttribute("role", "button");
			head.setAttribute("tabindex", "0");
			head.setAttribute("aria-expanded", String(open));
			head.createSpan({ cls: "vc-bs-stream-caret", text: open ? "▾" : "▸" });
			head.createSpan({ cls: "vc-bs-stream-month-k", text: k });
			head.createSpan({ cls: "vc-bs-stream-month-n", text: `${list.length} 篇` });

			// 就地折叠/展开，不走 refresh()：整块重绘会闪烁、且长列表里点中段月份时
			// 下方内容整体位移，视觉上像「跳了一下」。这里只动本月的卡片区。
			const toggle = () => {
				const nowOpen = head.classList.contains("is-folded");
				this.streamMonthOpen.set(k, nowOpen);
				head.classList.toggle("is-folded", !nowOpen);
				head.setAttribute("aria-expanded", String(nowOpen));
				(head.querySelector(".vc-bs-stream-caret") as HTMLElement).textContent =
					nowOpen ? "▾" : "▸";
				head.title = nowOpen ? "点击折叠该月" : `点击展开该月的 ${list.length} 篇`;
				// 折叠：移除已渲染的卡片；展开：按同一顺序重建（数据源是已排好序的 list）
				sec.querySelectorAll(".vc-bs-scard").forEach((c) => c.remove());
				if (nowOpen) {
					for (const { item, date } of list) {
						sec.appendChild(this.buildStreamCard(item, date));
					}
				}
			};
			head.addEventListener("click", toggle);
			head.addEventListener("keydown", (e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					toggle();
				}
			});
			head.title = open ? "点击折叠该月" : `点击展开该月的 ${list.length} 篇`;
			sec.appendChild(head);

			if (open) {
				for (const { item, date } of list) {
					sec.appendChild(this.buildStreamCard(item, date));
				}
			}
			wrap.appendChild(sec);
		}
		return wrap;
	}

	/**
	 * 已读事件流的单条卡片：绿色书脊 + 书名 + 读完日期 + 一行元信息。
	 *
	 * 视觉与书架里的 .vc-book-row 同源（同一套 --vc-moss / --vc-amber 令牌），
	 * 两处浏览来回切换不跳眼。用 div[role=button] + tabindex 而非 <button>：
	 * Obsidian 基线把所有 button 锁死 30px 高，多行内容会被压扁成一条线。
	 */
	private buildStreamCard(item: BookItem, date: string): HTMLElement {
		const path = item.file.path;

		const card = document.createElement("div");
		card.className = "vc-bs-scard";
		card.setAttribute("role", "button");
		card.setAttribute("tabindex", "0");
		card.setAttribute("data-path", path);
		card.title = "点击查看阅读详情";

		const spine = document.createElement("div");
		spine.className = "vc-bs-scard-spine";
		card.appendChild(spine);

		const main = document.createElement("div");
		main.className = "vc-bs-scard-main";

		// 第一行：书名 + 读完日期（日期右对齐，扫读时形成一条竖直时间轴）
		const top = document.createElement("div");
		top.className = "vc-bs-scard-top";
		const title = document.createElement("span");
		title.className = "vc-bs-scard-title";
		title.textContent = basename(path).replace(/\.md$/i, "");
		title.title = path;
		const dateEl = document.createElement("span");
		dateEl.className = "vc-bs-scard-date";
		dateEl.textContent = date.slice(5); // 只留 MM-DD：年份已在月份头上重复
		// VC-05：第一行只放文档名，日期挪到第二行信息带
		top.append(title);
		main.appendChild(top);

		// 第二行：元信息 + 「跳转笔记」按钮同排
		// 按钮放右侧固定、meta 用省略号截断（完整内容在 meta 的 title 里）：
		//   ① 不新增一行 —— 卡片高度不变，事件流一屏仍能看 8-9 条；
		//   ② 按钮始终完整可达，不会被长路径挤掉。
		// 为什么不让「点卡片」直接跳笔记：点卡片是「看这条的阅读详情（借阅/日期/字数）」，
		// 跳笔记是「离开本视图去读正文」——两件事意图不同，混在一个手势里会互相误伤。
		const parts: string[] = [];
		const seg = path.split("/");
		parts.push((seg.length > 1 ? seg[0] : "仓库根目录"));
		parts.push(`${formatWordCount(item.words)} 字`);
		const d = item.dates;
		if (d.start && d.done) {
			const days = Math.round(
				(new Date(d.done + "T00:00:00").getTime() -
					new Date(d.start + "T00:00:00").getTime()) /
					86400000,
			);
			if (days >= 0) parts.push(`借读 ${days} 天`);
		}
		if (item.rating > 0) parts.push(`⭐ ${item.rating}`);

		const foot = document.createElement("div");
		foot.className = "vc-bs-scard-foot";

		const meta = document.createElement("div");
		meta.className = "vc-bs-scard-meta";
		meta.textContent = parts.join(" · ");
		meta.title =
			"所属知识域：" + (seg.length > 1 ? seg[0] : "仓库根目录") +
			"\n完整路径：" + path +
			`\n字数：${item.words}（精确）` +
			(d.start ? `\n借阅：${d.start}` : "") +
			(d.done ? `\n读完：${d.done}` : "");
		foot.appendChild(meta);
		foot.appendChild(dateEl);

		// 阶段二：阅读会话统计（读了多久 / 最后阅读）——异步补齐，不阻塞卡片渲染
		const readSpan = document.createElement("span");
		readSpan.className = "vc-bs-scard-read";
		foot.appendChild(readSpan);
		void (async () => {
			const svc = getReadingSessionService();
			if (!svc) return;
			const all = await svc.getAllNoteStats();
			if (!readSpan.isConnected) return;
			const st = all[path];
			if (st && st.secs > 0) {
				readSpan.textContent =
					`读了 ${fmtDuration(st.secs)}` +
					(st.lastTs ? ` · 最后 ${dateKey(new Date(st.lastTs))}` : "");
				readSpan.classList.add("is-on");
			}
		})();

		// 跳转笔记：走工作区视图（getLeaf(false)，不是模态）—— 模态一关笔记就没了。
		// stopPropagation 是关键：不加的话点按钮会同时触发卡片的「阅读详情」，两个视图一起弹。
		const jump = document.createElement("button");
		jump.className = "vc-bs-scard-jump";
		jump.textContent = "跳转";
		jump.title = "在工作区打开《" + basename(path).replace(/\.md$/i, "") + "》";
		jump.addEventListener("click", (e) => {
			e.stopPropagation();
			e.preventDefault();
			try {
				void this.app.workspace.getLeaf(false).openFile(item.file);
			} catch (err) {
				logError("书架：跳转笔记失败", errText(err));
				new Notice(
					`打开笔记失败：${err instanceof Error ? err.message : String(err)}`,
				);
			}
		});
		foot.appendChild(jump);
		main.appendChild(foot);

		card.appendChild(main);

		// 点击 → 该笔记的「阅读详情」模态；失败必须显性化（否则表现为「点了没反应」）
		const open = () => {
			try {
				new ReadingDetailModal(this.app, this.plugin, item.file).open();
			} catch (e) {
				logError("书架：打开阅读详情失败", errText(e));
				new Notice(`打开阅读详情失败：${e instanceof Error ? e.message : String(e)}`);
			}
		};
		card.addEventListener("click", open);
		card.addEventListener("keydown", (e) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				open();
			}
		});
		return card;
	}

	/**
	 * 已读数据卡：今日已读 / 本月已读 / 总已读，一眼可见的阅读节奏概览。
	 * 今日/本月均以「已读日期」为准（与每月已读口径一致），总已读为已读层总数。
	 */
	private buildReadCountDashboard(layer: classifyResult): HTMLElement {
		const content = document.createElement("div");
		content.className = "vc-bs-readcount";

		const stats = document.createElement("div");
		stats.className = "vc-bs-stats";
		const stat = (value: string, label: string, tone: string) => {
			const c = document.createElement("div");
			c.className = "vc-bs-stat vc-bs-stat-" + tone;
			c.createSpan({ cls: "vc-bs-stat-val", text: value });
			c.createSpan({ cls: "vc-bs-stat-lbl", text: label });
			return c;
		};
		stats.appendChild(stat(String(layer.todayRead), "今日已读", "today"));
		stats.appendChild(stat(String(layer.thisMonthRead), "本月已读", "month"));
		stats.appendChild(stat(String(layer.read.length), "总已读", "read"));
		content.appendChild(stats);
		// 今日整理进度条：把「今日已读」这个孤立数字接上分母（每日整理目标）。
		const dailyBar = this.buildDailyGoalBar(layer);
		if (dailyBar) content.appendChild(dailyBar);
		// 口径缺口显式化：否则「总已读很大、今日/本月很小」看起来像统计错了
		if (layer.undatedRead > 0) {
			content.createDiv({
				cls: "vc-bs-readcount-note",
				text: `另有 ${layer.undatedRead} 篇已读缺少「已读日期」，未计入今日/本月（已按最近编辑时间保留在下方「每月已读」）。`,
			});
		}

		return buildCard({
			icon: "check-check",
			title: "已读统计",
			cls: "vc-bs-readcount-card",
			content,
		});
	}

	/**
	 * 每日整理目标的分母：优先用设置里的「每日整理目标」；
	 * 没设（=0）时退化到当前整理计划的每日需求量 needPerDay（与计划卡口径一致，
	 * 避免「有计划却看不到今日进度条」）；两者都没有则返回 0 → 整条进度条不渲染。
	 */
	private resolveDailyGoal(layer: classifyResult): { goal: number; fromPlan: boolean } {
		const raw = Number(this.plugin.settings.dailyReadGoal);
		if (Number.isFinite(raw) && raw > 0) {
			return { goal: Math.max(1, Math.floor(raw)), fromPlan: false };
		}
		const plans = this.plugin.settings.readingPlans ?? [];
		if (!plans.length) return { goal: 0, fromPlan: false };
		const active =
			plans.find((p) => p.id === this.plugin.settings.activePlanId) ?? plans[0];
		const stats = computePlanStats(active, layer.read.length, todayISO(), layer.todayRead);
		if (!stats.valid || stats.needPerDay <= 0) return { goal: 0, fromPlan: false };
		return { goal: stats.needPerDay, fromPlan: true };
	}

	/**
	 * 今日整理进度条：今日已读 / 每日目标（0–100% 封顶，超额单独标注）。
	 * 口径与「今日已读」统计完全一致（已读日期 == 今天），不引入第二套统计。
	 */
	private buildDailyGoalBar(layer: classifyResult): HTMLElement | null {
		const { goal, fromPlan } = this.resolveDailyGoal(layer);
		if (goal <= 0) return null;

		const today = layer.todayRead;
		const done = today >= goal;
		const wide = document.createElement("div");
		wide.className = "vc-bs-dailybar" + (done ? " is-done" : "");

		const head = document.createElement("div");
		head.className = "vc-bs-dailybar-head";
		head.createSpan({ cls: "vc-bs-dailybar-title", text: "今日整理" });
		head.createSpan({
			cls: "vc-bs-dailybar-val",
			text: done
				? `${today} / ${goal} 篇 · 已达标`
				: `${today} / ${goal} 篇 · 还差 ${goal - today} 篇`,
		});

		const track = document.createElement("div");
		track.className = "vc-bs-dailybar-track";
		track.setAttribute("role", "progressbar");
		track.setAttribute("aria-valuemin", "0");
		track.setAttribute("aria-valuemax", String(goal));
		track.setAttribute("aria-valuenow", String(Math.min(today, goal)));
		track.title = `今日已整理 ${today} 篇 / 目标 ${goal} 篇`;
		const fill = document.createElement("div");
		fill.className = "vc-bs-dailybar-fill";
		fill.style.width = Math.max(0, Math.min(100, Math.round((today / goal) * 100))) + "%";
		track.appendChild(fill);

		wide.append(head, track);
		// 只在「分母来自计划」时解释一句：否则用户改了设置会困惑「为什么还是 3 篇」
		if (fromPlan) {
			wide.createDiv({
				cls: "vc-bs-dailybar-hint",
				text: "目标取自整理计划的每日需求量；可在 设置 → 书架与阅读 → 每日整理目标 单独设定。",
			});
		}
		return wide;
	}

	/** 顶部仪表盘：数据卡片统计 + 行动建议。 */
	private buildTopDashboard(layer: classifyResult): HTMLElement {
		const content = document.createElement("div");
		content.className = "vc-bs-topdash";

		// ── 数据卡片统计 ──
		const stats = document.createElement("div");
		stats.className = "vc-bs-stats";
		// onClick：派生统计支持「点进去看具体是哪些」——数字没有出口就等于没有意义
		const stat = (value: string, label: string, tone: string, onClick?: () => void) => {
			const c = document.createElement("div");
			c.className =
				"vc-bs-stat vc-bs-stat-" + tone + (onClick ? " is-clickable" : "");
			c.createSpan({ cls: "vc-bs-stat-val", text: value });
			c.createSpan({ cls: "vc-bs-stat-lbl", text: label });
			if (onClick) {
				c.title = "点击查看具体是哪些笔记";
				c.addEventListener("click", onClick);
			}
			return c;
		};
		const priorityCount = [...layer.unread, ...layer.reading, ...layer.read].filter(
			(b) => b.dates.priority === "优先",
		).length;
		stats.appendChild(stat(String(layer.total), "笔记总数", "total"));
		stats.appendChild(stat(String(layer.unread.length), "未读", "unread"));
		stats.appendChild(stat(String(layer.reading.length), "在读", "reading"));
		stats.appendChild(stat(String(layer.read.length), "已读", "read"));
		// 久未动：未读 + 在读 中距上次编辑 ≥ IDLE_DAYS 天的笔记（知识库生命周期停滞信号）
		const idleItems = [...layer.unread, ...layer.reading].filter((b) => b.idle);
		stats.appendChild(stat(String(priorityCount), "优先", "priority"));
		stats.appendChild(
			stat(String(idleItems.length), "久未动", "idle", () => this.openIdleList(idleItems)),
		);
		stats.appendChild(stat(String(layer.gone.length), "绝版", "gone"));
		content.appendChild(stats);

		// 说明：原来这里的「阅读三态分布条」已并入下方「阅读完成度」卡片（三段堆叠 + 图例），
		// 避免同一屏出现两份未读/在读/已读分布。
		// 本卡只保留「数据快照」；下一步建议已上移到顶部「下一步该做什么」卡统一聚合，
		// 不再在此重复泛泛的套话（否则用户看完一堆统计卡还是不知道先干哪件）。

		const card = buildCard({
			icon: "bar-chart-3",
			title: "整理概览",
			cls: "vc-bs-topdash-card",
			content,
		});
		return card;
	}

	/** 打开「超期未读完」清单：让「其中超期 N 本」这个数字有出口。 */
	private openOverdueList(items: BookItem[]): void {
		const sorted = [...items].sort(
			(a, b) =>
				Math.max(0, daysSinceISO(b.dates.plan ?? "")) -
				Math.max(0, daysSinceISO(a.dates.plan ?? "")),
		);
		new BookListModal(this.app, {
			title: `超期未读完 · ${sorted.length} 本`,
			icon: "alarm-clock",
			entries: sorted.map((b) => {
				const days = Math.max(0, daysSinceISO(b.dates.plan ?? ""));
				return {
					file: b.file,
					note: `在读 · 计划完成日 ${b.dates.plan ?? "—"}`,
					badge: days > 0 ? `超期 ${days} 天` : undefined,
				};
			}),
			emptyText: "没有超期的在读笔记。",
		}).open();
	}

	/** 打开「久未动」清单：让「久未动 N 篇」这个数字有出口。 */
	private openIdleList(items: BookItem[]): void {
		const sorted = [...items].sort((a, b) => b.idleDays - a.idleDays);
		new BookListModal(this.app, {
			title: `久未动 · ${sorted.length} 篇`,
			icon: "hourglass",
			entries: sorted.map((b) => ({
				file: b.file,
				note: `${b.status} · 最近编辑 ${b.idleDays >= 0 ? b.idleDays : "—"} 天前`,
				badge: b.idleDays >= 0 ? `${b.idleDays} 天` : undefined,
			})),
			emptyText: "没有久未动的笔记。",
			hint: `阈值：未读 / 在读 且距上次编辑 ≥ ${IDLE_DAYS} 天。点击任一笔记可直接打开。`,
		}).open();
	}

	/**
	 * 「我的借阅」行动摘要卡（P0）：常驻顶部，把逾期预警从"在读层内"提升到首页强提示。
	 * 展示：在读 N 本 / 超期 M 本 / 最久未动 X 天（指向最久那本，点击定位）。
	 * 超期项用低饱和暖色（--vc-clay）强调，符合地层色板，不刺眼。
	 */
	private buildBorrowActionCard(layer: classifyResult): HTMLElement {
		const reading = layer.reading;
		const overdue = reading.filter((b) => b.overdue);
		// 最久未动的在读笔记：按"开始日期"最早者；无开始日期则按最近编辑时间最早者。
		let oldest: BookItem | null = null;
		let oldestDays = 0;
		for (const b of reading) {
			const ref = b.dates.start ? new Date(b.dates.start + "T00:00:00") : new Date(b.mtime);
			if (isNaN(ref.getTime())) continue;
			const days = Math.floor((Date.now() - ref.getTime()) / 86400000);
			if (!oldest || days > oldestDays) {
				oldest = b;
				oldestDays = days;
			}
		}

		const content = document.createElement("div");
		content.className = "vc-bs-borrow";

		const line = (
			label: string,
			value: string,
			tone: string,
			onClick?: () => void,
			clickTitle?: string,
		) => {
			const row = document.createElement("div");
			row.className = "vc-bs-borrow-row vc-bs-borrow-" + tone;
			const l = document.createElement("span");
			l.className = "vc-bs-borrow-lbl";
			l.textContent = label;
			const v = document.createElement("span");
			v.className = "vc-bs-borrow-val";
			v.textContent = value;
			row.append(l, v);
			if (onClick) {
				row.classList.add("is-clickable");
				row.addEventListener("click", onClick);
				row.title = clickTitle ?? "点击定位到这本笔记";
			}
			return row;
		};

		content.appendChild(
			line("借阅中（在读）", `${reading.length} 本`, reading.length ? "reading" : "muted"),
		);
		content.appendChild(
			line(
				"其中超期",
				overdue.length ? `${overdue.length} 本 · 点击查看` : "无",
				overdue.length ? "overdue" : "muted",
				overdue.length ? () => this.openOverdueList(overdue) : undefined,
				"点击查看超期的是哪几本",
			),
		);
		if (oldest) {
			content.appendChild(
				line(
					"最久未动",
					`${oldestDays} 天（${basename(oldest.file.path)}）`,
					"oldest",
					() => this.locateNote(oldest!.file.path),
				),
			);
		}

		return buildCard({
			icon: "book-open",
			title: "我的借阅",
			cls: "vc-bs-borrow-card",
			content,
		});
	}

	/**
	 * 顶部「下一步该做什么」卡：**把散落在各仪表盘卡里的信号聚合成排好优先级的下一步**。
	 *
	 * 这是用户对「数据展示那部分」的核心不满点 —— 之前 5+ 张统计卡并列、各自只给数字，
	 * 唯一的"行动建议"（`buildActionTips`）又是一堆不排序、不指向具体某篇的套话，
	 * 用户看完不知道先干哪件。这张卡按紧急度排出 1–4 条可直接点击执行的下一步：
	 *   逾期在读 > 久未动 > 优先队列没推进 > 在读未收尾 > 未读占比过高
	 * 每条都带一个动作（点开就是对应清单 / 定位），让"数据"真正变成"行动"。
	 */
	private buildNextActionsCard(layer: classifyResult, allFiles: TFile[]): HTMLElement {
		const content = document.createElement("div");
		content.className = "vc-bs-next";

		const overdue = layer.reading.filter((b) => b.overdue);
		const idle = [...layer.unread, ...layer.reading].filter((b) => b.idle);
		// 未完成（未读/在读）的优先笔记 = 优先队列的下一批（与 buildQueueCard 口径一致）
		const priorityTodo = [...layer.unread, ...layer.reading].filter(
			(b) => b.dates.priority === "优先",
		);
		const unreadPct = layer.total
			? Math.round((layer.unread.length / layer.total) * 100)
			: 0;

		type Step = { icon: string; text: string; tone: string; run?: () => void };
		const steps: Step[] = [];

		if (layer.total === 0) {
			steps.push({
				icon: "inbox",
				text: "书架还是空的——编辑或导入一些笔记，就能开始整理。",
				tone: "muted",
			});
		} else {
			// ① 逾期在读：最该先处理的，优先级最高
			if (overdue.length) {
				steps.push({
					icon: "alarm-clock",
					tone: "overdue",
					text: `${overdue.length} 本在读已超期，先处理最紧急的那本。`,
					run: () => this.openOverdueList(overdue),
				});
			}
			// ② 久未动：知识库生命周期停滞信号
			if (idle.length) {
				steps.push({
					icon: "hourglass",
					tone: "idle",
					text: `${idle.length} 篇久未动（≥${IDLE_DAYS} 天），该归档、重读或放下。`,
					run: () => this.openIdleList(idle),
				});
			}
			// ③ 优先队列今天还没动：给出"今天先读 1 本"的明确小目标
			if (priorityTodo.length && layer.todayRead === 0) {
				steps.push({
					icon: "list-ordered",
					tone: "priority",
					text: `优先队列还有 ${priorityTodo.length} 本待读，今天先读 1 本？`,
					run: () => this.openPriorityList(priorityTodo),
				});
			}
			// ④ 在读但没触发前几项：提醒收尾（非紧急，垫底）
			if (layer.reading.length && steps.length < 3) {
				steps.push({
					icon: "book-open",
					tone: "reading",
					text: `有 ${layer.reading.length} 篇在读，整理完记得标「已读」收尾。`,
				});
			}
			// ⑤ 未读占比过高：提示从「未读书架」下手
			if (unreadPct >= 60 && steps.length < 4) {
				steps.push({
					icon: "layers",
					tone: "unread",
					text: `未读占 ${unreadPct}%（${layer.unread.length} 本），从「未读书架」挑几篇。`,
				});
			}
		}

		if (!steps.length) {
			content.createDiv({
				cls: "vc-bs-next-empty",
				text: "当前没有要紧事——仓库状态清爽，享受阅读吧。",
			});
		} else {
			for (const s of steps.slice(0, 4)) {
				const row = document.createElement("div");
				row.className =
					"vc-bs-next-step vc-bs-next-" + s.tone + (s.run ? " is-clickable" : "");
				const ic = document.createElement("span");
				ic.className = "vc-bs-next-icon";
				setIcon(ic, s.icon);
				const tx = document.createElement("span");
				tx.className = "vc-bs-next-text";
				tx.textContent = s.text;
				row.append(ic, tx);
				if (s.run) {
					row.title = "点击查看具体是哪些笔记";
					row.addEventListener("click", s.run);
				}
				content.appendChild(row);
			}
		}

		return buildCard({
			icon: "sparkles",
			title: "下一步该做什么",
			cls: "vc-bs-next-card",
			content,
		});
	}

	/** 打开「优先待读」清单：让优先队列这个"下一步"有出口（点开即按排期排序）。 */
	private openPriorityList(items: BookItem[]): void {
		const sorted = [...items].sort((a, b) =>
			(a.dates.plan ?? "9999-99-99").localeCompare(b.dates.plan ?? "9999-99-99"),
		);
		new BookListModal(this.app, {
			title: `优先待读 · ${sorted.length} 本`,
			icon: "list-ordered",
			entries: sorted.map((b) => ({
				file: b.file,
				note: `${b.status} · ${b.dates.plan ? "计划 " + b.dates.plan : "未排期"}`,
			})),
			emptyText: "没有优先标记的待读笔记。",
		}).open();
	}

	/**
	 * 图书馆「缺失能力」①：优先队列（下一批要读的笔记）。
	 *
	 * 历史问题（2026-09-23 修正）：原名「待整理队列」，但口径只有「阅读优先级 = 优先」一条、
	 * 不看阅读状态，于是**已读的笔记只要还挂着「优先」就赖在队列里不走** —— 一个「队列」
	 * 却永远清不空；而且卡片名是「整理」维度、内容其实是「排期」维度，两者对不上。
	 * 现在：只收未完成的（未读 / 在读）优先笔记，已读的显式告知「已完成，不计入」。
	 */
	private buildQueueCard(layer: classifyResult, allFiles: TFile[]): HTMLElement {
		const content = document.createElement("div");
		content.className = "vc-bs-queue";

		const items: { file: TFile; plan?: string; status: string }[] = [];
		/** 已完成（已读）的优先笔记数：不进队列，只用于显式提示，免得用户以为漏了。 */
		let doneCount = 0;
		for (const f of allFiles) {
			const cache = this.app.metadataCache.getFileCache(f);
			const fm = cache?.frontmatter;
			if (fm?.[READING_PRIORITY_FIELD] !== "优先") continue;
			const d = getReadingDates(fm as Record<string, unknown>);
			const status = getReadingStatus(this.app, f);
			if (status === "已读") {
				doneCount++;
				continue;
			}
			items.push({ file: f, plan: d.plan, status });
		}
		items.sort((a, b) => {
			if (!a.plan && !b.plan) return 0;
			if (!a.plan) return 1;
			if (!b.plan) return -1;
			return a.plan.localeCompare(b.plan);
		});

		const head = document.createElement("div");
		head.className = "vc-bs-queue-head";
		head.createSpan({ cls: "vc-bs-queue-count", text: `${items.length} 本待读` });
		if (items.length) {
			const hint = document.createElement("span");
			hint.className = "vc-bs-queue-hint";
			const withPlan = items.filter((i) => i.plan).length;
			hint.textContent = withPlan < items.length ? `（${withPlan} 本已排期）` : "全部已排期";
			head.appendChild(hint);
		}
		content.appendChild(head);

		if (items.length === 0) {
			content.appendChild(buildEmptyState({ compact: true, icon: "list-ordered", text: "暂无优先待读", sub: "在书卡上标记「优先」，就会进入这条队列。" }));
		} else {
			const list = document.createElement("div");
			list.className = "vc-bs-queue-list";
			const SHOW = 6;
			const shown = items.slice(0, SHOW);
			for (const it of shown) {
				const row = document.createElement("div");
				row.className = "vc-bs-queue-item is-clickable";
				row.title = "点击定位到该笔记";
				const name = document.createElement("span");
				name.className = "vc-bs-queue-name";
				name.textContent = basename(it.file.path);
				const meta = document.createElement("span");
				meta.className = "vc-bs-queue-meta";
				const planTxt = it.plan ?? "未排期";
				meta.textContent = `${planTxt} · ${it.status}`;
				row.append(name, meta);
				row.addEventListener("click", () => this.locateNote(it.file.path));
				list.appendChild(row);
			}
			content.appendChild(list);
			if (items.length > SHOW) {
				content.createDiv({
					cls: "vc-bs-queue-more",
					text: `还有 ${items.length - SHOW} 本…`,
				});
			}
		}

		// 显式说明「已读的优先笔记被排除了」，否则用户会以为队列漏了东西。
		if (doneCount > 0) {
			content.createDiv({
				cls: "vc-bs-queue-done",
				text: `另有 ${doneCount} 本已读的优先笔记（已完成，不计入队列）`,
			});
		}

		return this.makeCollapsible(
			buildCard({
				icon: "list-ordered",
				title: "优先队列",
				cls: "vc-bs-queue-card",
				content,
			}),
			"card:queue",
		);
	}

	/**
	 * 图书馆「缺失能力」②：借阅历史时间线。
	 * 遍历全部 md 取 开始日期/已读日期，按日期倒序取前 N 条。
	 * 数据源已存在（阅读画像用过），低风险；大库已由 N 上限控量。
	 */
	private buildBorrowHistoryCard(allFiles: TFile[]): HTMLElement {
		const content = document.createElement("div");
		content.className = "vc-bs-hist";
		content.createDiv({ cls: "vc-bs-hist-loading", text: "正在读取借阅记录…" });

		// 账本是异步读取（按月分片解析），先渲染折叠卡外壳，读到后回填内容。
		void this.fillBorrowHistory(content, allFiles);

		return this.makeCollapsible(
			buildCard({
				icon: "history",
				title: "借阅历史",
				cls: "vc-bs-hist-card",
				content,
			}),
			"card:hist",
		);
	}

	/**
	 * 借阅历史的数据装配：**账本优先 + frontmatter 回填**。
	 *
	 * 语义统一（用户 2026-09-23 定调）：借阅 = 转入「在读」，归还 = 转入「已读」，
	 * 不另立一套平行概念 —— 两个来源说的都是同一个状态机。
	 *
	 * 来源优先级：
	 *  1. `chronicle` 的 `read.set` 事件：不可变、带精确时间戳，是权威来源；
	 *  2. 笔记 frontmatter 的 开始日期 / 已读日期：**回填**编年史开启前的历史（仅日期级）。
	 * 去重口径：同一篇笔记同一方向（借 / 还）已有账本事件时，不再回填该条，
	 * 避免同一次借阅在时间线上出现两行。
	 */
	private async fillBorrowHistory(content: HTMLElement, allFiles: TFile[]): Promise<void> {
		type Ev = { path: string; kind: "借" | "还"; date: string; precise: boolean };
		const events: Ev[] = [];
		/** 已有账本事件的 `${path}\0${kind}` 集合，用于回填去重。 */
		const fromLedger = new Set<string>();

		// ── 来源 1：编年史账本（权威） ──
		try {
			const recs = await chronicle.getAll();
			for (const r of recs) {
				if (r.k !== "read.set" || !r.p || !r.v) continue;
				const kind = r.v === "已读" ? "还" : r.v === "在读" ? "借" : null;
				if (!kind) continue; // 重置为未读不算一次借阅事件
				const d = new Date(r.t);
				const hh = String(d.getHours()).padStart(2, "0");
				const mm = String(d.getMinutes()).padStart(2, "0");
				events.push({ path: r.p, kind, date: `${dateKey(d)} ${hh}:${mm}`, precise: true });
				fromLedger.add(`${r.p}\u0000${kind}`);
			}
		} catch (e) {
			logError("借阅历史：读取编年史账本失败", errText(e));
		}

		// ── 来源 2：frontmatter 回填（编年史开启前的历史，仅日期级） ──
		for (const f of allFiles) {
			const cache = this.app.metadataCache.getFileCache(f);
			const fm = cache?.frontmatter;
			if (!fm) continue;
			const d = getReadingDates(fm as Record<string, unknown>);
			if (d.start && !fromLedger.has(`${f.path}\u0000借`)) {
				events.push({ path: f.path, kind: "借", date: d.start, precise: false });
			}
			if (d.done && !fromLedger.has(`${f.path}\u0000还`)) {
				events.push({ path: f.path, kind: "还", date: d.done, precise: false });
			}
		}

		// 倒序：账本是「日期 时分」、回填是「日期」，前缀相同的天然可比。
		events.sort((a, b) => b.date.localeCompare(a.date));

		content.empty();
		const N = 8;
		const top = events.slice(0, N);

		if (top.length === 0) {
			content.appendChild(buildEmptyState({ compact: true, icon: "history", text: "还没有借阅记录", sub: "标记「在读 / 已读」后，这里会显示时间线。" }));
			return;
		}

		const tl = document.createElement("div");
		tl.className = "vc-bs-hist-list";
		for (const e of top) {
			const row = document.createElement("div");
			row.className = `vc-bs-hist-item is-clickable vc-bs-hist-${e.kind === "借" ? "borrow" : "return"}`;
			row.title = "点击定位到该笔记";
			const dot = document.createElement("span");
			dot.className = "vc-bs-hist-dot";
			const txt = document.createElement("span");
			txt.className = "vc-bs-hist-txt";
			txt.textContent = `${e.date} · ${e.kind === "借" ? "借阅" : "归还"} ${basename(e.path)}`;
			// 来源标注：让人一眼看出这条是精确账本记录还是日期级回填。
			const src = document.createElement("span");
			src.className = "vc-bs-hist-src";
			src.textContent = e.precise ? "账本" : "回填";
			src.title = e.precise
				? "来自编年史账本：不可变、精确到分"
				: "来自笔记的 开始日期/已读日期：编年史开启前的历史，仅日期级";
			row.append(dot, txt, src);
			row.addEventListener("click", () => this.locateNote(e.path));
			tl.appendChild(row);
		}
		content.appendChild(tl);

		if (events.length > N) {
			content.createDiv({
				cls: "vc-bs-hist-more",
				text: `共 ${events.length} 条记录，仅显示最近 ${N} 条`,
			});
		}
		content.createDiv({
			cls: "vc-bs-hist-note",
			text: "账本 = 编年史记录的状态变迁（精确到分、不可变）；回填 = 笔记里的开始/已读日期（编年史开启前的历史，仅日期级）。",
		});
	}

	/**
	 * 图书馆「缺失能力」③：热门/高频访问。
	 * 快照后端：取 IndexFileEntry.versions.length（编辑次数）Top N。
	 * git 后端（无 getAllEntries）：优雅降级，标注"快照后端专属"，不报错。
	 */
	private buildHotCard(): HTMLElement {
		const content = document.createElement("div");
		content.className = "vc-bs-hot";

		const src = this.plugin.changeSource;
		const getAllEntries = src?.getAllEntries;
		if (!getAllEntries) {
			content.createDiv({
				cls: "vc-bs-hot-degraded",
				text: "高频访问榜为快照后端专属。当前使用 git 后端，无本地版本计数（如需此榜请切换到快照后端）。",
			});
			return this.makeCollapsible(
				buildCard({
					icon: "flame",
					title: "高频访问榜",
					cls: "vc-bs-hot-card",
					content,
				}),
				"card:hot",
			);
		}

		const card = this.makeCollapsible(
			buildCard({
				icon: "flame",
				title: "高频访问榜",
				cls: "vc-bs-hot-card",
				content,
			}),
			"card:hot",
		);

		// getAllEntries 为异步（快照后端读取分桶索引），内部异步填充，避免阻塞视图渲染。
		void (async () => {
			try {
				const entries = await getAllEntries();
				if (this.closed) return;
				const top = entries
					.map((e) => ({ path: e.path, n: e.versions?.length ?? 0 }))
					.filter((x) => x.n > 0)
					.sort((a, b) => b.n - a.n)
					.slice(0, 8);

				content.empty();
				if (top.length === 0) {
					content.appendChild(buildEmptyState({ compact: true, icon: "file-clock", text: "暂无版本记录", sub: "编辑笔记后，这里会按编辑次数展示高频笔记。" }));
					return;
				}
				const list = document.createElement("div");
				list.className = "vc-bs-hot-list";
				const max = top[0].n || 1;
				for (const it of top) {
					const row = document.createElement("div");
					row.className = "vc-bs-hot-item is-clickable";
					row.title = "点击定位到该笔记";
					const name = document.createElement("span");
					name.className = "vc-bs-hot-name";
					name.textContent = basename(it.path);
					const track = document.createElement("span");
					track.className = "vc-bs-hot-track";
					const bar = document.createElement("span");
					bar.className = "vc-bs-hot-bar";
					bar.style.width = Math.round((it.n / max) * 100) + "%";
					track.appendChild(bar);
					const cnt = document.createElement("span");
					cnt.className = "vc-bs-hot-cnt";
					cnt.textContent = `${it.n} 次`;
					row.append(name, track, cnt);
					row.addEventListener("click", () => this.locateNote(it.path));
					list.appendChild(row);
				}
				content.appendChild(list);
			} catch {
				content.empty();
				content.appendChild(buildEmptyState({ compact: true, icon: "triangle-alert", text: "高频访问榜加载失败", sub: "快照索引读取异常，稍后会自动重试。" }));
			}
		})();

		return card;
	}

	/** 阅读完成度：未读 / 在读 / 已读 三段分布（堆叠条 + 图例计数）。 */
	private buildReadProgressDashboard(layer: classifyResult): HTMLElement {
		const content = document.createElement("div");
		content.className = "vc-bs-readprog";

		const total = layer.total || 0;
		const unread = layer.unread.length;
		const reading = layer.reading.length;
		const read = layer.read.length;
		const pct = (n: number) => (total ? Math.round((n / total) * 100) : 0);
		const labelOf = (tone: string) => (tone === "unread" ? "未读" : tone === "reading" ? "在读" : "已读");

		const header = document.createElement("div");
		header.className = "vc-bs-readprog-head";
		header.createSpan({ cls: "vc-bs-readprog-title", text: "阅读完成度" });
		header.createSpan({
			cls: "vc-bs-readprog-val",
			text: `已读 ${read} / ${total}（${pct(read)}%）`,
		});

		// 三段堆叠条：未读 | 在读 | 已读（为 0 的段不占位）
		const track = document.createElement("div");
		track.className = "vc-bs-readprog-track";
		const segs: Array<[number, string]> = [
			[unread, "unread"],
			[reading, "reading"],
			[read, "read"],
		];
		for (const [n, tone] of segs) {
			if (n <= 0) continue;
			const seg = document.createElement("div");
			seg.className = `vc-bs-readprog-seg is-${tone}`;
			seg.style.width = (total ? (n / total) * 100 : 0) + "%";
			seg.title = `${labelOf(tone)} ${n} 篇（${pct(n)}%）`;
			track.appendChild(seg);
		}

		// 图例：未读 / 在读 / 已读 + 篇数（取代原先只有一条「已读」的单段进度条）
		const legend = document.createElement("div");
		legend.className = "vc-bs-readprog-legend";
		const legendItem = (tone: string, n: number) => {
			const it = document.createElement("span");
			it.className = "vc-bs-readprog-legend-item";
			it.createSpan({ cls: `vc-bs-readprog-dot is-${tone}` });
			it.createSpan({ text: `${labelOf(tone)} ${n}` });
			return it;
		};
		legend.append(
			legendItem("unread", unread),
			legendItem("reading", reading),
			legendItem("read", read),
		);

		// ★ 总整理进度水位池（2026-11-17）：左侧竖向池体 + 由底部升起的水位 = 已读 / 总数。
		//   与三段条同口径（layer.read.length / layer.total），只是换一种「还差多少才满」的直觉表达；
		//   不给它单独的卡片，避免同一个数字在两张卡里各说一遍（卡片汤）。
		const poolCol = document.createElement("div");
		poolCol.className = "vc-bs-pool-col";
		const pool = document.createElement("div");
		pool.className = "vc-bs-pool";
		pool.setAttribute("role", "img");
		pool.setAttribute("aria-label", `总整理进度 ${pct(read)}%：已读 ${read} / 共 ${total} 篇`);
		pool.title = `总整理进度 ${pct(read)}%（已读 ${read} / 共 ${total} 篇）`;
		const water = document.createElement("div");
		water.className = "vc-bs-pool-water";
		water.style.height = (total ? (read / total) * 100 : 0) + "%";
		pool.appendChild(water);
		const poolPct = document.createElement("div");
		poolPct.className = "vc-bs-pool-pct";
		poolPct.textContent = `${pct(read)}%`;
		poolCol.append(pool, poolPct);

		const side = document.createElement("div");
		side.className = "vc-bs-readprog-side";
		side.append(track, legend);
		if (total > 0) {
			const remain = total - read;
			side.createDiv({
				cls: "vc-bs-pool-note",
				text:
					remain > 0
						? `水位 ${pct(read)}% · 还剩 ${remain} 篇待整理`
						: "水位已满 · 全部整理完成",
			});
		}

		const main = document.createElement("div");
		main.className = "vc-bs-readprog-main";
		main.append(poolCol, side);

		content.append(header, main);
		return buildCard({
			icon: "check-circle",
			title: "阅读完成度",
			cls: "vc-bs-readprog-card",
			content,
		});
	}

	/**
	 * 每月已读：近 6 个自然月柱状图 + 扁平明细列表。
	 * 修复点：① 月份之间加分隔（不再黏连）；② 补零月柱（月份连续，不再跳月）；
	 * ③ 卡片默认收起；④ 明细由 <details> 手风琴改为扁平列表（每月一行 + 文件 chips）。
	 */
	private buildMonthlyReadDashboard(layer: classifyResult): HTMLElement {
		const content = document.createElement("div");
		content.className = "vc-bs-monthly";
		const cardKey = "card:monthly";

		// 近 6 个自然月（含零月），新→旧；列表只列有已读的月份。
		const months = recentMonths(layer.monthlyRead, 6);
		const nonEmpty = months.filter((m) => m.count > 0);

		if (nonEmpty.length === 0) {
			content.appendChild(buildEmptyState({ compact: true, icon: "calendar-x", text: "还没有已读笔记", sub: "标记已读后，这里会按月统计。" }));
			return this.makeCollapsible(
				buildCard({ icon: "calendar", title: "每月已读", cls: "vc-bs-monthly-card", content }),
				cardKey,
			);
		}

		// 明细：扁平列表（不是 <details> 手风琴），每月一行 + 文件 chips（超出上限折叠为 +N）
		// 先建明细：上方月份数据卡要按 key 定位跳转过来。
		const list = document.createElement("div");
		list.className = "vc-bs-monthly-list";
		const monthEls = new Map<string, HTMLElement>();
		const MAX_CHIPS = 12;
		for (const m of nonEmpty) {
			const item = document.createElement("div");
			item.className = "vc-bs-monthly-item";
			monthEls.set(m.key, item); // 供上方月份卡点击定位
			const row = document.createElement("div");
			row.className = "vc-bs-monthly-row";
			row.createSpan({ cls: "vc-bs-monthly-sum-k", text: m.key });
			row.createSpan({ cls: "vc-bs-monthly-sum-n", text: `${m.count} 篇` });
			item.appendChild(row);
			// BH-09（2026-10-29）：明细由「文件 chips（一行铺开像标签）」改为**正常列表**
			// ——一文件一行，左对齐、可点开，和书架其它条目同一套读法，不再挤成胶囊汤。
			const files = document.createElement("div");
			files.className = "vc-bs-monthly-filelist";
			for (const f of m.files.slice(0, MAX_CHIPS)) {
				// 行只显示笔记名（去掉 .md），完整路径放 title
				const fl = files.createEl("button", {
					cls: "vc-bs-monthly-file-row",
					text: f.replace(/\.md$/i, ""),
				});
				fl.title = f;
				fl.addEventListener("click", () => {
					const af = this.app.vault.getAbstractFileByPath(f);
					if (af) this.app.workspace.getLeaf(false).openFile(af as any);
				});
			}
			if (m.files.length > MAX_CHIPS) {
				files.createSpan({
					cls: "vc-bs-monthly-file-row vc-more",
					text: `还有 ${m.files.length - MAX_CHIPS} 篇…`,
				});
			}
			item.appendChild(files);
			list.appendChild(item);
		}

		// ★ 月份数据卡（替代柱状图）：与顶部「已读统计」同一套数值卡语言。
		// 之所以弃用柱状图：柱子的填充曾因嵌套 color-mix 在部分环境解析失败而透明，
		// 只剩悬空的数字；数据卡更稳，也更适合一眼读数。点击可跳到该月明细。
		const stats = document.createElement("div");
		stats.className = "vc-bs-stats vc-bs-monthly-stats";
		for (const m of months) {
			const zero = m.count === 0;
			const cell = document.createElement("div");
			cell.className =
				"vc-bs-stat vc-bs-stat-read" + (zero ? " is-dim" : "") + (zero ? "" : " is-clickable");
			cell.createSpan({ cls: "vc-bs-stat-val", text: String(m.count) });
			cell.createSpan({ cls: "vc-bs-stat-lbl", text: m.key.slice(2) }); // "YYYY-MM" → "YY-MM"
			cell.title = `${m.key}：${m.count} 篇已读`;
			if (!zero) {
				cell.addEventListener("click", () => {
					monthEls.get(m.key)?.scrollIntoView({ block: "nearest" });
				});
			}
			stats.appendChild(cell);
		}

		content.appendChild(stats);
		content.appendChild(list);

		return this.makeCollapsible(
			buildCard({ icon: "calendar", title: "每月已读", cls: "vc-bs-monthly-card", content }),
			cardKey,
		);
	}

	/** 在读书架：按 优先 / 普通·未超期 / 超期逾期 派生拆成三个子区（不新增存储）。 */
	private buildReadingLayers(
		items: BookItem[],
		src: VaultChangelog["changeSource"],
	): HTMLElement {
		const wrap = document.createElement("div");
		wrap.className = "vc-bs-reading-wrap";

		const priority = items.filter((b) => b.dates.priority === "优先" && !b.overdue);
		const normal = items.filter((b) => b.dates.priority !== "优先" && !b.overdue);
		const overdue = items.filter((b) => b.overdue);

		wrap.appendChild(
			this.buildLayer("reading", "flame", "优先在读", "标记优先整理的笔记", priority, src, "reading:priority"),
		);
		wrap.appendChild(
			this.buildLayer("reading", "book-open", "在读中", "正在整理，未超期", normal, src, "reading:normal"),
		);
		if (overdue.length > 0) {
			wrap.appendChild(
				this.buildLayer("reading", "alert-triangle", "超期逾期", "已超过计划日期仍未完成", overdue, src, "reading:overdue"),
			);
		}
		return wrap;
	}

	/** 一层书架大卡片。书卡按文件夹层级分组，每组显示局部整理进度。 */
	private buildLayer(
		key: LayerKey,
		icon: string,
		title: string,
		sub: string,
		items: BookItem[],
		src: VaultChangelog["changeSource"],
		cardKey: string = key,
	): HTMLElement {
		const filtered = items.filter((b) => this.matchFilter(b));
		this.sortItems(filtered);

		const content = document.createElement("div");
		content.className = "vc-bs-layer-body";

		if (filtered.length === 0) {
			content.appendChild(buildEmptyState({ compact: true, icon: "layers", text: "这层书架还空着", sub: "换个筛选条件，或把笔记标成这个状态。" }));
		} else {
			// 按文件夹层级分组（保持真实目录树结构，不拍平）。
			const tree = buildFolderTree(filtered);
			content.appendChild(
				this.renderFolderNodes(tree, src, key, 0),
			);
		}

		// 标题带副标题 + 计数徽标（用 DOM 操作注入 span，避免 buildCard 把 HTML 当纯文本）
		const card = buildCard({
			icon,
			title: title,
			cls: "vc-shelf-layer",
			content,
		});

		// 在 card-head 的标题文字旁注入计数徽标 + 展开/折叠全部按钮
		const cardHead = card.querySelector(".vc-card-head") as HTMLElement;
		if (cardHead) {
			// 强制 inline 视觉分隔：深色地层条带 + 底部强调线（绕过 CSS 优先级/合并问题）
			cardHead.style.cssText =
				"background: color-mix(in srgb, var(--vc-strata-line, #6b5a4a) 16%, var(--background-secondary)) !important;" +
				"border-bottom: 2px solid color-mix(in srgb, var(--vc-strata-line, #6b5a4a) 32%, var(--background-modifier-border)) !important;" +
				"padding: 8px 12px !important;";
			if (sub) {
				const subEl = document.createElement("span");
				subEl.className = "vc-bs-layer-sub";
				subEl.textContent = sub;
				cardHead.appendChild(subEl);
			}
			if (filtered.length > 0) {
				const badge = document.createElement("span");
				badge.className = "vc-bs-count";
				badge.textContent = String(filtered.length);
				cardHead.appendChild(badge);
			}
			// 展开/折叠全部：统一切换本层所有文件夹 body 的 is-collapsed
			if (filtered.length > 0) {
								// 2026-12-05：文字「折叠全部」→ 两颗固定语义图标钮（本层批量展开/折叠）。
				// 与头部卡的收起箭头无关：这里管的是本层所有文件夹 body；没意义的那颗置灰。
				const bodies = Array.from(content.querySelectorAll(".vc-bs-folder-body")) as HTMLElement[];
				const canExpand = bodies.some((b) => b.classList.contains("is-collapsed"));
				const canCollapse = bodies.some((b) => !b.classList.contains("is-collapsed"));
				const applyAll = (collapsed: boolean) => {
					for (const b of bodies) b.classList.toggle("is-collapsed", collapsed);
					content.querySelectorAll(".vc-bs-folder-toggle").forEach((t) => {
						(t as HTMLElement).textContent = collapsed ? "▶" : "▼";
					});
				};
				const bExpand = iconBtn(cardHead, ICON_EXPAND_ALL, "展开本层所有文件夹", "vc-bs-toggle-all", () => applyAll(false));
				bExpand.disabled = !canExpand;
				const bCollapse = iconBtn(cardHead, ICON_COLLAPSE_ALL, "折叠本层所有文件夹", "vc-bs-toggle-all-collapse", () => applyAll(true));
				bCollapse.disabled = !canCollapse;
			}
		}

		// ★ 层默认折叠：只展开「在读」（及其子层），其余收起，立刻缩短下拉距离。
		// 折叠态记在 this.layerCollapsed（key 稳定），局部重绘后保留用户选择。
		return this.makeLayerCollapsible(card, cardKey, this.layerDefaultOpen(cardKey));
	}

	/**
	 * 书架层（未读/在读/已读/绝版）是否默认展开。
	 * - 选中某个具体阅读状态时，只展开该状态层（其余收起，避免被其它层稀释）。
	 * - 非状态筛选（搜索/标签/字数区间）激活时，展开全部以便看到命中结果。
	 * - 默认（全部 / 优先）：只展开「在读」（含其拆分的三子层）。
	 */
	private layerDefaultOpen(key: string): boolean {
		const f = this.readFilter;
		if (f === "未读") return key.startsWith("unread");
		if (f === "在读") return key.startsWith("reading");
		if (f === "已读") return key.startsWith("read");
		if (this.searchText || this.tagFilter || this.filters.wordRange !== "all") return true;
		return key.startsWith("reading");
	}

	/** 给书架层卡片加折叠开关（标题栏右侧 ▸/▾），默认态由 layerDefaultOpen 决定。 */
	private makeLayerCollapsible(card: HTMLElement, key: string, defaultOpen: boolean): HTMLElement {
		const toggle = document.createElement("span");
		toggle.className = "vc-card-collapse vc-layer-collapse";
		toggle.title = "折叠 / 展开本层";
		const apply = (collapsed: boolean) => {
			card.classList.toggle("vc-card-collapsed", collapsed);
			toggle.textContent = collapsed ? "▸" : "▾";
		};
		const stored = this.layerCollapsed.get(key);
		const collapsed = stored === undefined ? !defaultOpen : stored;
		apply(collapsed);
		toggle.addEventListener("click", (e) => {
			e.stopPropagation();
			const nowCollapsed = !card.classList.contains("vc-card-collapsed");
			this.layerCollapsed.set(key, nowCollapsed);
			apply(nowCollapsed);
		});
		card.querySelector(".vc-card-head")?.appendChild(toggle);
		return card;
	}

	/** 「已筛选 X ✕」回显条：筛选激活时显示命中篇数 + 一键清除全部筛选。 */
	private buildFilterBar(matched: number, active: boolean): HTMLElement | null {
		if (!active) return null;
		const bar = document.createElement("div");
		bar.className = "vc-bs-filterbar";
		const txt = document.createElement("span");
		txt.className = "vc-bs-filterbar-txt";
		txt.textContent = `已筛选 ${matched} 篇`;
		const clear = document.createElement("button");
		clear.className = "vc-bs-filterbar-clear";
		clear.textContent = "✕ 清除筛选";
		clear.addEventListener("click", () => this.clearAllFilters());
		bar.append(txt, clear);
		return bar;
	}

	/** 清除全部筛选（状态/标签/字数区间/搜索），并重置工具栏搜索框与状态筛选。 */
	private clearAllFilters(): void {
		this.filters = {
			status: "all",
			tags: [],
			folders: [],
			wordRange: "all",
			sort: "name",
		};
		this.tagFilter = null;
		this.groupBy = "none";
		this.searchText = "";
		this.readFilter = "all";
		this.blockFilter = "all";
		const sb = this.containerEl.querySelector(".vc-bs-search") as HTMLInputElement | null;
		if (sb) sb.value = "";
		this.refresh();
	}

	/**
	 * 每个文件夹的「全状态」阅读进度：Map<目录路径, {total, read}>。
	 *
	 * 为什么要单独算一张表：书卡的文件夹树是按**当前层**构建的
	 * （未读书架只含未读、在读书架只含在读…），而每层都是单一状态 ——
	 * 层内 `status === "已读"` 的计数在未读/在读层**恒为 0**、在已读层**恒等于总数**，
	 * 于是分组头的「X/Y 已读」在每一层都是 0% 或 100%，等于恒定无信息
	 * （用户实测：未读书架某文件夹显示 0/18，且把一本标为已读只会变成 0/17，仍是 0%）。
	 *
	 * 这里改用「未读 + 在读 + 已读」的并集做分母，进度才代表
	 * 「这个文件夹整体读完了多少」。绝版（已删除）不计入 —— 它已不是可读对象。
	 * 两张树按 `FolderNode.path` 对齐。
	 */
	private computeFolderProgress(allBooks: BookItem[]): Map<string, { total: number; read: number }> {
		const map = new Map<string, { total: number; read: number }>();
		const walk = (nodes: FolderNode[]) => {
			for (const n of nodes) {
				map.set(n.path, { total: n.total, read: n.read });
				walk(n.children);
			}
		};
		// buildFolderTree 的聚合已经自下而上算好 total/read，这里直接取用。
		walk(buildFolderTree(allBooks));
		return map;
	}

	/**
	 * 递归渲染文件夹树节点。
	 * 文件夹是骨架；每层缩进体现真实目录层级，文件夹分组头显示局部整理进度。
	 * 文件夹内的书卡再按当前「分组维度」(groupBy) 二级分组（阅读状态/字数/进度/评分/标签）。
	 * 书卡总数用「加载更多」分页控制，避免大仓库一次性渲染数千 DOM。
	 */
	private renderFolderNodes(
		nodes: FolderNode[],
		src: VaultChangelog["changeSource"],
		layer: LayerKey,
		depth: number,
	): HTMLElement {
		const wrap = document.createElement("div");
		wrap.className = "vc-bs-tree";

		for (const node of nodes) {
			const nodeEl = document.createElement("div");
			nodeEl.className = "vc-bs-tree-node";
			nodeEl.style.marginLeft = depth > 0 ? "14px" : "0";

			// 文件夹分组头（可点击折叠/展开）
			const head = document.createElement("div");
			head.className = "vc-bs-folder-head";

			const toggle = document.createElement("span");
			toggle.className = "vc-bs-folder-toggle";
			toggle.textContent = node.children.length || node.books.length ? "▶" : "";
			if (node.children.length || node.books.length) {
				head.addEventListener("click", () => {
					const body = nodeEl.querySelector(".vc-bs-folder-body") as HTMLElement;
					if (body) {
						body.classList.toggle("is-collapsed");
						toggle.textContent = body.classList.contains("is-collapsed") ? "▶" : "▼";
					}
				});
			}

			const iconSpan = document.createElement("span");
			iconSpan.className = "vc-bs-folder-icon";
			setIcon(iconSpan, "folder");
			const name = document.createElement("span");
			name.className = "vc-bs-folder-name";
			// 顶层真实路径（去掉占位前缀，展示 vault 实际目录结构）；保留 title 显示完整路径。
			const displayName = node.name === "📁 仓库根目录"
				? "仓库根目录（散落笔记）"
				: node.name;
			name.textContent = displayName;
			name.title = node.name === "📁 仓库根目录"
				? "这些笔记直接位于仓库顶层，没有放进任何子文件夹"
				: node.name;
			const prog = document.createElement("span");
			prog.className = "vc-bs-folder-prog";
			// 进度取「全状态」口径（见 computeFolderProgress）：用层内数据算不出真实进度，
			// 未读/在读层恒 0%、已读层恒 100%。查不到（理论上不会）则退回节点自身聚合值。
			const all = this.folderProgressAll.get(node.path);
			const progTotal = all ? all.total : node.total;
			const progRead = all ? all.read : node.read;
			const readPct = progTotal ? Math.round((progRead / progTotal) * 100) : 0;
			// VC-03（2026-11-12）：右侧两行制 = 第一行 X/Y，第二行「已读 N%」；
			// 与左侧文件夹名的两行 clamp 对齐，窄屏不再一个省略号带过。
			const l1 = document.createElement("span");
			l1.className = "vc-bs-folder-prog-l1";
			l1.textContent = `${progRead}/${progTotal}`;
			const l2 = document.createElement("span");
			l2.className = "vc-bs-folder-prog-l2";
			l2.textContent = `已读 ${readPct}%`;
			prog.append(l1, l2);
			prog.title = `该文件夹共 ${progTotal} 篇（未读 / 在读 / 已读，不含绝版），其中已读 ${progRead} 篇`;
			head.append(toggle, iconSpan, name, prog);
			nodeEl.appendChild(head);

			// 文件夹内容区：顶层默认展开，深层默认折叠
			const body = document.createElement("div");
			body.className = "vc-bs-folder-body" + (depth === 0 ? "" : " is-collapsed");

			// 子文件夹（递归，缩进 +1）
			if (node.children.length) {
				body.appendChild(
					this.renderFolderNodes(node.children, src, layer, depth + 1),
				);
			}

			// 本节点书卡：按所选维度二级分组
			if (node.books.length) {
				const groups = groupBooksBy(node.books, this.groupBy, layer);
				for (const g of groups) {
					const sub = document.createElement("div");
					sub.className = "vc-bs-subgroup";
					const subHead = document.createElement("div");
					subHead.className = "vc-bs-subgroup-head";
					const subName = document.createElement("span");
					subName.className = "vc-bs-subgroup-name";
					subName.textContent = g.label;
					const subCount = document.createElement("span");
					subCount.className = "vc-bs-subgroup-count";
					subCount.textContent = String(g.items.length);
					subHead.append(subName, subCount);
					sub.appendChild(subHead);

					const list = document.createElement("div");
					list.className = "vc-book-list";
					// 分页下放：每个二级分组独立"加载更多"，避免全局一刀切导致
					// 后续文件夹/分组完全不显示（图书馆不会"前 100 本上架、第 101 本消失"）。
					const renderChunk = (from: number) => {
						const slice = g.items.slice(from, from + LAYER_PAGE);
						for (const b of slice) {
							list.appendChild(this.buildBook(b, src, layer));
						}
						return from + slice.length;
					};
					let shown = renderChunk(0);
					sub.appendChild(list);
					if (g.items.length > shown) {
						const more = document.createElement("button");
						more.className = "vc-bs-loadmore";
						more.textContent = `加载更多（剩余 ${g.items.length - shown} 本）`;
						more.addEventListener("click", () => {
							shown = renderChunk(shown);
							if (g.items.length <= shown) more.remove();
							else more.textContent = `加载更多（剩余 ${g.items.length - shown} 本）`;
						});
						sub.appendChild(more);
					}
					body.appendChild(sub);
				}
			}

			nodeEl.appendChild(body);
			wrap.appendChild(nodeEl);
		}

		return wrap;
	}

	/** 一张书卡（三段式：顶部文件名 / 中间正文预览 / 底部元信息+操作按钮）。 */
	private buildBook(
		item: BookItem,
		src: VaultChangelog["changeSource"],
		layer: LayerKey,
	): HTMLElement {
		const file = item.file;
		const tfile = file instanceof TFile ? file : null;
		const path = tfile ? tfile.path : (file as { path: string }).path;

		const row = document.createElement("div");
		row.className = "vc-book-row" + (layer === "gone" ? " is-gone" : "");
		row.setAttribute("tabindex", "0");
		row.setAttribute("data-path", path); // 供阅读画像联动定位

		// 左侧阅读态色条
		const spine = document.createElement("div");
		spine.className = "vc-book-spine";
		if (item.status === "在读") spine.classList.add("is-reading");
		else if (item.status === "已读") spine.classList.add("is-read");
		row.appendChild(spine);

		// ═══ 顶部：文件名 + 状态徽标 ═══
		const top = document.createElement("div");
		top.className = "vc-book-top";

		const title = document.createElement("span");
		title.className = "vc-book-title";
		title.textContent = basename(path);
		title.title = path; // hover 显示完整路径
		top.appendChild(title);

		if (item.status !== "未读") {
			const badge = document.createElement("span");
			badge.className = `vc-read-badge is-${readingClass(item.status)}`;
			badge.textContent = `${item.status === "在读" ? "●" : "✓"} ${item.status}`;
			top.appendChild(badge);
		}

		// 久未动标记：未读/在读 且距上次编辑 ≥ IDLE_DAYS 天 → 生命周期停滞信号，提示尽早整理
		if (item.idle) {
			const idleBadge = document.createElement("span");
			idleBadge.className = "vc-book-idle";
			idleBadge.textContent = "⏳ 久未动";
			idleBadge.setAttribute("data-idle-days", String(item.idleDays));
			idleBadge.title = `距上次编辑 ${item.idleDays} 天${
				item.status === "未读" ? "，仍未开始阅读" : "，仍在阅读中"
			}——建议尽早整理或归档。`;
			top.appendChild(idleBadge);
		}
		row.appendChild(top);

		// ═══ 索书号（所属顶层文件夹，常显，替代仅 hover 路径） ═══
		const topFolder = (() => {
			const seg = path.split("/");
			if (seg.length <= 1) return "仓库根目录（散落笔记）";
			return seg[0];
		})();
		const loc = document.createElement("div");
		loc.className = "vc-book-loc";
		loc.textContent = topFolder;
		loc.title = "所属知识域：" + topFolder + "\n完整路径：" + path;
		row.appendChild(loc);

		// ═══ 中间：正文预览（懒加载，填满 ~5 行） ═══
		const excerpt = document.createElement("div");
		excerpt.className = "vc-book-excerpt";
		if (tfile && layer !== "gone") {
			// 异步读取正文前 ~130 字符（约填满5行），不阻塞渲染
			void this.app.vault.cachedRead(tfile).then((text) => {
				if (this.closed || !text || !row.isConnected) return;
				// 去掉 frontmatter（--- ... ---），压缩连续空白避免长串硬换行导致行数虚高
				const cleaned = text
					.replace(/^---[\s\S]*?---\s*/m, "")
					.replace(/\s+/g, " ")
					.trim();
				// 不手动加省略号：交给 CSS line-clamp:5 自动处理，保证所有卡片统一 5 行
				const preview = cleaned.length > 130 ? cleaned.slice(0, 130) : cleaned;
				excerpt.textContent = preview || "（空笔记）";
			}).catch(() => {
				excerpt.textContent = "";
			});
		} else if (layer === "gone") {
			excerpt.textContent = "此笔记已被删除或移出仓库";
		} else {
			excerpt.textContent = "";
		}
		row.appendChild(excerpt);

		// ═══ 底部：日期·字数 + 标签 + 操作按钮（竖向排列） ═══
		const bottom = document.createElement("div");
		bottom.className = "vc-book-bottom";

		// 第一行：元信息 + 操作按钮并排
		const bottomRow = document.createElement("div");
		bottomRow.className = "vc-book-bottom-row";
		bottom.appendChild(bottomRow);

		// 左侧：元信息（字数改用紧凑格式，腾出横向空间给右侧操作菜单）
		const meta = document.createElement("span");
		meta.className = "vc-book-meta";
		const when = item.mtime ? fmtDate(new Date(item.mtime).toISOString()) : "";
		const parts: string[] = [];
		if (when) parts.push(when);
		parts.push(`${formatWordCount(item.words)} 字`);
		meta.textContent = parts.join(" · ");
		// 紧凑值可能被误读为精确值 → 精确字数（与日期）留在 title 里，信息不丢。
		meta.title = (when ? when + " · " : "") + `${item.words} 字（精确）`;
		bottomRow.appendChild(meta);

		// 操作按钮：收敛为**单个菜单按钮**。旧版把「历史 / 借阅 / 已读」三个图标
		// （🕘 / 📖 / ✓）平铺在卡片上，用户反馈「看不懂这三个按钮是什么意思」；
		// 现在点开一个菜单，每一项都用完整文字描述操作。
		bottomRow.appendChild(this.buildBookActionMenu(item, tfile, layer, src, path));

		// 第二行：标签（紧凑，最多2个；只显示顶级标签，用 ▸ 提示有子标签，完整路径留 title）
		if (item.tags.length > 0) {
			const tagsRow = document.createElement("span");
			tagsRow.className = "vc-book-tags-inline";
			item.tags.slice(0, 2).forEach((t) => {
				const parts = t.replace(/^#/, "").split("/");
				const hasChildren = t.includes("/");
				const tag = document.createElement("span");
				tag.className = "vc-book-tag-sm";
				tag.textContent = "#" + parts[0] + (hasChildren ? " ▸" : "");
				tag.title = t;
				tagsRow.appendChild(tag);
			});
			if (item.tags.length > 2) {
				const more = document.createElement("span");
				more.className = "vc-book-tag-sm vc-more";
				more.textContent = `+${item.tags.length - 2}`;
				more.title = item.tags.slice(2).join(", ");
				tagsRow.appendChild(more);
			}
			bottom.appendChild(tagsRow);
		}

		// 第三行：极简阅读周期（方案 A，仅一行，完整信息进模态）
		const cycle = this.buildBookCycleLine(item);
		if (cycle) {
			const cycleEl = document.createElement("div");
			cycleEl.className = "vc-book-cycle" + (item.overdue ? " is-overdue" : "");
			cycleEl.textContent = cycle;
			cycleEl.title = "完整阅读周期请打开笔记属性面板查看";
			bottom.appendChild(cycleEl);
		}

		row.appendChild(bottom);

		// 点击卡片 → 跳转到源笔记（排除按钮点击）
		const openFile = () => {
			if (layer === "gone" || !tfile) return;
			void this.app.workspace.getLeaf().openFile(tfile);
		};
		row.addEventListener("click", openFile);
		row.addEventListener("keydown", (e) => {
			if (e.key === "Enter") openFile();
		});

		return row;
	}

	/** 书卡底部一行极简周期（方案 A）。缺字段优雅省略；未读不显示。 */
	private buildBookCycleLine(item: BookItem): string {
		const d = item.dates;
		const m = (s?: string) => (s ? s.slice(5) : "");
		if (item.status === "已读") {
			if (!d.done) return "";
			return `${m(d.done)} 读完`;
		}
		if (item.status === "在读") {
			if (item.overdue && d.plan) {
				// 超期天数（用本地日期，避免 UTC 跨时区偏一天）
				const now = new Date();
				const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
				const diff = Math.round(
					(new Date(today + "T00:00:00").getTime() -
						new Date(d.plan + "T00:00:00").getTime()) /
						86400000,
				);
				return `⚠ 逾期 ${diff} 天（计划 ${m(d.plan)}）`;
			}
			if (d.plan) return `计划 ${m(d.plan)}`;
			return "";
		}
		return "";
	}

	/**
	 * 书卡操作菜单：单个按钮 → 下拉菜单（每项都是完整中文描述）。
	 *
	 * 取代旧版的三个纯图标按钮（🕘 历史 / 📖 借阅 / ✓ 已读）——用户反馈
	 * 「看不太懂标签上边那三个按钮的含义」。现在入口只有一个，点开后逐条列出
	 * 「查看历史版本 / 开始借阅 / 标记为已读 / 重置为未读」等文字操作，不必猜图标；
	 * 同时把三个按钮的横向宽度收敛成一个，缓解窄卡片的挤压。
	 */
	private buildBookActionMenu(
		item: BookItem,
		tfile: TFile | null,
		layer: LayerKey,
		src: VaultChangelog["changeSource"],
		path: string,
	): HTMLElement {
		const wrap = document.createElement("span");
		wrap.className = "vc-book-actions";

		const acts: { label: string; run: () => void }[] = [];

		if (tfile && layer !== "gone") {
			if (src) {
				acts.push({
					label: "查看历史版本",
					run: () => new FileHistoryModal(this.app, src, path, this.plugin.store).open(),
				});
			}
			// 每个状态只列真正有意义的动作。注意「借阅」的判定必须是 `=== 未读`：
			// 旧版写成 `!== 在读`，导致已读卡片同时出现「借阅」与「重新借阅」——
			// 两者都是写回「在读」，是同一个动作。图标按钮时代不易察觉，文字菜单里会显得很蠢。
			if (item.status === "未读") {
				acts.push({ label: "开始借阅（标记为在读）", run: () => void this.onSet(tfile, "在读") });
			}
			if (item.status !== "已读") {
				acts.push({ label: "标记为已读", run: () => void this.onSet(tfile, "已读") });
			}
			if (item.status === "已读") {
				// Phase 0 借阅闭环：已读=归还可循环。提供「重新借阅」入口回到在读，
				// 不清除已读日期历史（setReadingStatus 进入在读仅补开始日期），形成闭环。
				acts.push({ label: "重新借阅（回到在读）", run: () => void this.onSet(tfile, "在读") });
			}
			if (item.status !== "未读") {
				acts.push({ label: "重置为未读", run: () => void this.onSet(tfile, "未读") });
			}
		}
		if (layer === "gone") {
			acts.push({
				label: "恢复原文（从快照 / git 历史找回内容重建文件）",
				run: () => void this.onRestore(src, path),
			});
		}

		if (!acts.length) return wrap;

		const btn = wrap.createEl("button", {
			cls: "vc-book-act-btn vc-book-menu-btn",
			text: "操作 ▾",
			title: `选择要执行的操作：${acts.map((a) => a.label).join(" / ")}`,
		});
		btn.addEventListener("click", (e) => {
			// 阻止冒泡：书卡整卡点击会打开笔记，菜单按钮不应顺带触发它。
			e.stopPropagation();
			const menu = new Menu();
			for (const a of acts) {
				menu.addItem((mi) => {
					mi.setTitle(a.label);
					mi.onClick(a.run);
				});
			}
			menu.showAtMouseEvent(e);
		});
		return wrap;
	}

	private matchFilter(b: BookItem): boolean {
		if (this.readFilter === "优先") {
			if (b.dates.priority !== "优先") return false;
		} else if (this.readFilter !== "all" && b.status !== this.readFilter) {
			return false;
		}
		// 有块 / 无块（P1-2）：插件没装时这项不会出现；万一被预设打开，按「不命中」处理而不是全放行
		if (this.blockFilter !== "all") {
			if (!this.blockFileSet) return false;
			const has = this.blockFileSet.has(b.file.path);
			if (this.blockFilter === "has" ? !has : has) return false;
		}
		if (this.tagFilter) {
			const t = this.tagFilter;
			if (!b.tags.some((tag) => tag === t || tag.startsWith(t + "/"))) return false;
		}
		if (this.filters.wordRange !== "all") {
			const bucket = WORD_BUCKETS.find((x) => x.key === this.filters.wordRange);
			if (bucket) {
				const w = b.words;
				if (w < bucket.min || w >= bucket.max) return false;
			}
		}
		if (this.searchText) {
			const q = this.searchText;
			const p = b.file instanceof TFile ? b.file.path : (b.file as { path: string }).path;
			const hitName = basename(p).toLowerCase().includes(q);
			const hitTag = b.tags.some((t) => t.toLowerCase().includes(q));
			const hitBody = b.excerptText.toLowerCase().includes(q);
			return hitName || hitTag || hitBody;
		}
		return true;
	}

	/** 书架排序：书名（默认）/ 借阅日期（开始日期，空排末尾）/ 字数（降序）。 */
	private sortItems(items: BookItem[]): void {
		const mode = this.filters.sort;
		items.sort((a, b) => {
			if (mode === "words") return b.words - a.words;
			if (mode === "start") {
				const sa = a.dates.start ?? "";
				const sb = b.dates.start ?? "";
				if (sa === sb) return basename(a.file.path).localeCompare(basename(b.file.path), "zh");
				return sb === "" ? -1 : sa === "" ? 1 : sb.localeCompare(sa);
			}
			return basename(a.file.path).localeCompare(basename(b.file.path), "zh");
		});
	}

	private async onSet(file: TFile, status: ReadingStatus): Promise<void> {
		// 先取旧状态：成功后要提供「撤销」回到它（写入后旧值就没了）。
		let prev: ReadingStatus = "未读";
		try {
			prev = getReadingStatus(this.app, file);
		} catch (e) {
		  /* 缓存未就绪时退化为「未读」，不影响主流程 */
		  swallow('views/bookshelf-view:silent', e)
		}
		try {
			await setReadingStatus(this.app, file, status);
			this.refresh(); // 只刷新书架区，保留滚动与焦点
			this.plugin.readingProfileRefresh(); // 联动刷新阅读画像视图
			// 联动刷新读书日历等其它视图（自定义事件；书架自身也在监听，重复刷新无副作用）
			this.app.workspace.trigger("vc:note-props-changed" as any);

			// 成功反馈：书架会重排（笔记换到另一层），卡片可能折叠在文件夹里，
			// 视觉变化不明显 → 用底部居中浮层明确告知，并给出「撤销」。
			const act = status === "在读" ? "借阅" : status === "已读" ? "标记已读" : "重置为未读";
			showActionToast({
				icon: status === "在读" ? "book-open" : status === "已读" ? "check-circle" : "rotate-ccw",
				tone: status === "未读" ? "warn" : "success",
				title: `${act}成功`,
				sub: `${file.basename} → ${status}`,
				// 状态确实发生变化时才提供撤销（避免「撤销到同一个状态」的无意义按钮）
				action:
					prev !== status
						? { label: "撤销", onClick: () => void this.onSet(file, prev) }
						: undefined,
			});
		} catch (e) {
			const msg = (e as Error)?.message ?? String(e);
			// 失败多为该文件 frontmatter（YAML）损坏，processFrontMatter 无法解析 → 明确指引。
			showActionToast({
				icon: "alert-triangle",
				tone: "error",
				title: "更新阅读状态失败",
				sub: `${msg} — 若该文件 YAML 损坏，请手动修复 frontmatter 后重试。`,
				duration: 9000,
			});
		}
	}

	/** 阅读画像联动：展开并滚动定位到指定 path 的书卡。 */
	locateNote(path: string): void {
		const scroller = this.containerEl.querySelector(".view-content") as HTMLElement | null;
		const target = this.containerEl.querySelector(
			`.vc-book-row[data-path="${CSS.escape(path)}"]`,
		) as HTMLElement | null;
		if (!target) {
			new Notice("该笔记不在书架当前视图中");
			return;
		}
		// 展开所有祖先 folder-body（去掉 is-collapsed）
		let p = target.parentElement;
		while (p && p !== this.containerEl) {
			if (p.classList.contains("vc-bs-folder-body")) {
				p.classList.remove("is-collapsed");
			}
			p = p.parentElement;
		}
		target.scrollIntoView({ behavior: "smooth", block: "center" });
		target.classList.add("vc-book-located");
		window.setTimeout(() => target.classList.remove("vc-book-located"), 1800);
		if (scroller) {
			// 确保滚动条容器可见
			scroller.scrollTop = target.offsetTop - 120;
		}
	}

	private async onRestore(
		src: VaultChangelog["changeSource"],
		path: string,
	): Promise<void> {
		try {
			if (!src) {
				new Notice("变动索引不可用，无法恢复");
				return;
			}
			await src.restoreVersion(path, path);
			new Notice("已恢复：" + basename(path));
			this.refresh();
		} catch (e) {
			new Notice("恢复失败：" + (e as Error).message);
		}
	}
}

function readingClass(s: ReadingStatus): string {
	return s === "在读" ? "reading" : s === "已读" ? "read" : "unread";
}

function basename(p: string): string {
	const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
	return i >= 0 ? p.slice(i + 1) : p;
}

function fmtDate(iso: string): string {
	const d = new Date(iso);
	if (isNaN(d.getTime())) return "—";
	const now = new Date();
	const days = Math.floor((now.getTime() - d.getTime()) / 86400000);
	if (days <= 0) return "今天";
	if (days === 1) return "昨天";
	if (days < 30) return `${days}天前`;
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

interface LayerCounts {
	unread: number;
	reading: number;
	read: number;
}

/** 每月已读统计：key = "YYYY-MM"，value = 该月「已读」笔记（按「已读日期」归月）。 */
interface MonthlyRead {
	key: string;
	count: number;
	files: string[];
}

/**
 * 近 n 个自然月（含无已读的「零月」），按**新→旧**返回。以「最新一条统计所在月」为锚点，
 * 缺失的自然月补 count=0 —— 否则「每月已读」柱状图会跳过空月，x 轴月份不连续、看起来像统计错误。
 * 无任何统计时以「当前月」为锚点。
 */
/**
 * P0（2026-11-14）：已读事件流的**唯一**日期口径 —— 已读日期优先，缺失回退最近编辑时间。
 * 年度小卡、事件流列表、顶部「每月已读」三处都调它，否则无 dates.done 的历史笔记
 * 会进列表 / 月度统计却不进年度卡，数字互相打脸。
 */
export function readEventDate(b: { dates: { done?: string }; mtime?: number }): string {
	return b.dates.done || (b.mtime ? dateKey(new Date(b.mtime)) : "");
}

export function recentMonths(monthly: MonthlyRead[], n: number, now = new Date()): MonthlyRead[] {
	const map = new Map(monthly.map((m) => [m.key, m]));
	const anchor = monthly[0]?.key; // monthly 已按 key 降序（新→旧）
	let y = now.getFullYear();
	let mo = now.getMonth() + 1; // 1–12
	if (anchor && /^\d{4}-\d{2}$/.test(anchor)) {
		y = Number(anchor.slice(0, 4));
		mo = Number(anchor.slice(5, 7));
	}
	const out: MonthlyRead[] = [];
	for (let i = 0; i < n; i++) {
		const key = `${y}-${String(mo).padStart(2, "0")}`;
		out.push(map.get(key) ?? { key, count: 0, files: [] });
		mo--;
		if (mo === 0) {
			mo = 12;
			y--;
		}
	}
	return out;
}

/** 把 catch 到的 unknown 转成可落日志的字符串（logError 第二参数只收 string）。 */
function errText(e: unknown): string {
	return e instanceof Error ? (e.stack ?? e.message) : String(e);
}

type classifyResult = {
	unread: BookItem[];
	reading: BookItem[];
	read: BookItem[];
	gone: BookItem[];
	total: number;
	monthlyRead: MonthlyRead[];
	/** 今日已读（已读日期 == 今天）。 */
	todayRead: number;
	/** 本月已读（已读日期 落在当前自然月）。 */
	thisMonthRead: number;
	/** 已读但缺少「已读日期」的笔记数（计入总已读，但不计入今日/本月，需显式提示）。 */
	undatedRead: number;
};

/** 由 TFile 构造 BookItem（读取状态/标签/字数/编辑时间/评分/进度）。 */
function makeBookItem(app: VaultChangelog["app"], file: TFile, override?: ReadingStatus): BookItem {
	const status = override ?? getReadingStatus(app, file);
	const cache = app.metadataCache.getFileCache(file);
	const fm = cache?.frontmatter ?? {};
	// 评分：只读用户自有字段，数字 1–5，容错非数字→0。
	const rawRating = fm["评分"];
	const rating =
		typeof rawRating === "number" && rawRating > 0 ? Math.min(6, Math.round(rawRating))
		: typeof rawRating === "string" && /^\d+(\.\d+)?$/.test(rawRating.trim())
			? Math.min(6, Math.round(parseFloat(rawRating)))
			: 0;
	const progress = typeof fm["阅读进度"] === "string" ? fm["阅读进度"].trim() : "";
	const dates = getReadingDates(fm);
	const overdue = status === "在读" && isOverdue(dates.plan);
	const stalled =
		status === "在读" && !!dates.start && daysSinceISO(dates.start) >= STALL_DAYS;
	const { idleDays, idle } = idleInfo(status, file.stat.mtime);
	const item: BookItem = {
		file,
		status,
		tags: getNoteTags(app, file),
		words: getNoteWordCount(app, file),
		mtime: file.stat.mtime,
		rating,
		progress,
		dates,
		overdue,
		stalled,
		idleDays,
		idle,
		excerptText: "",
	};
	// 正文检索摘要改为「搜索时才按需填充」（见 fillExcerpts），不再首屏对每个文件 cachedRead，
	// 避免大库首屏 N 次并发读造成 IO 风暴/卡顿（M3）。
	return item;
}

/** 绝版占位（已删除文件不在库里，仅用于展示路径）。 */
function makeGoneItem(path: string): BookItem {
	return {
		file: { path } as TFile,
		status: "未读",
		tags: [],
		words: 0,
		mtime: 0,
		rating: 0,
		progress: "",
		dates: {},
		overdue: false,
		stalled: false,
		idleDays: -1,
		idle: false,
		excerptText: "",
	};
}

/**
 * 直接遍历全库 markdown 笔记，按阅读状态分桶整理书架。
 * 不依赖变动索引——这就是「笔记整理」独立于「仓库变动」的核心。
 */
function classify(app: VaultChangelog["app"], files: TFile[]): classifyResult {
	const unread: BookItem[] = [];
	const reading: BookItem[] = [];
	const read: BookItem[] = [];
	const gone: BookItem[] = [];
	const monthlyMap = new Map<string, MonthlyRead>();

	for (const file of files) {
		const item = makeBookItem(app, file);
		if (item.status === "未读") unread.push(item);
		else if (item.status === "在读") reading.push(item);
		else read.push(item);

		// 已读笔记按「已读日期」归月到「每月已读」统计（而非最近编辑时间）→
		// 改旧笔记不再虚高本月。 **缺失 已读日期 的笔记回退到最近编辑时间**：
		// 否则历史遗留 / 手动标记的已读笔记会凭空从月度图表里消失（数据完整性）。
		if (item.status === "已读") {
			const key = readEventDate(item).slice(0, 7);
			if (key) {
				const rec = monthlyMap.get(key) ?? { key, count: 0, files: [] };
				rec.count++;
				rec.files.push(basename(file.path));
				monthlyMap.set(key, rec);
			}
		}
	}

	const monthlyRead = Array.from(monthlyMap.values()).sort((a, b) =>
		b.key.localeCompare(a.key),
	);
	const total = files.length;

	// 今日 / 本月 已读：**严格**按「已读日期」判定（没有日期就不算），
	// 避免"改了下旧笔记"就被算成今天/本月读完 —— 这正是改用已读日期归月的初衷。
	// 缺日期的笔记不会凭空消失：它们仍计入「总已读」，并在下方卡片显式提示数量。
	const todayKey = todayISO();
	const thisMonthKey = todayKey.slice(0, 7);
	let todayRead = 0;
	let thisMonthRead = 0;
	let undatedRead = 0;
	for (const item of read) {
		const done = item.dates.done;
		if (!done) {
			undatedRead++;
			continue;
		}
		if (done === todayKey) todayRead++;
		if (done.slice(0, 7) === thisMonthKey) thisMonthRead++;
	}

	return {
		unread,
		reading,
		read,
		gone,
		total,
		monthlyRead,
		todayRead,
		thisMonthRead,
		undatedRead,
	};
}

/**
 * 文件夹树节点：name 为当前目录名（或「📁 仓库根目录」占位），
 * children 为子目录，books 为直接落在该目录下的书卡（不含子目录）。
 * total/read 为子树聚合统计，供分组头显示局部整理进度。
 */
interface FolderNode {
	name: string;
	/**
	 * 该目录的 vault 相对路径（无尾斜杠）；「📁 仓库根目录」占位节点与根容器为 ""。
	 * 用于把「当前层的树」与「全状态的进度表」按路径对齐 —— 两者是两棵独立的树。
	 */
	path: string;
	/** 该节点直接承载的书卡（不含子目录下的）。 */
	books: BookItem[];
	/** 子目录节点。 */
	children: FolderNode[];
	/** 子树（含子孙）书卡总数。 */
	total: number;
	/** 子树中「已读」书卡数。 */
	read: number;
}

/** 收集树内所有叶子书卡（含子孙目录）。 */
function collectLeaves(nodes: FolderNode[]): BookItem[] {
	const out: BookItem[] = [];
	const walk = (ns: FolderNode[]) => {
		for (const n of ns) {
			out.push(...n.books);
			walk(n.children);
		}
	};
	walk(nodes);
	return out;
}

/**
 * 按书卡路径的目录结构构建层级树（保持 vault 真实文件夹层级，不拍平）。
 * 根下的顶层目录直接作为树的第一层；无目录的笔记归入「📁 仓库根目录」。
 * 绝版笔记（path 可能已不存在）同样按记录路径尽量挂树，路径缺失归仓库根目录。
 */
function buildFolderTree(items: BookItem[]): FolderNode[] {
	// 根容器：children 即顶层目录；其余字段仅用于聚合。
	const root: FolderNode = { name: "", path: "", books: [], children: [], total: 0, read: 0 };

	for (const item of items) {
		const dir = dirOf(item.file.path); // 不含文件名的目录部分
		const parts = dir ? dir.split("/").filter(Boolean) : [];
		let cur = root;
		for (const p of parts) {
			let next = cur.children.find((c) => c.name === p);
			if (!next) {
				next = {
					name: p,
					path: cur.path ? `${cur.path}/${p}` : p,
					books: [],
					children: [],
					total: 0,
					read: 0,
				};
				cur.children.push(next);
			}
			cur = next;
		}
		cur.books.push(item);
	}

	// 排序：目录按名称、未知位置置顶便于发现；聚合统计自下而上。
	const sortAndAggregate = (n: FolderNode): void => {
		n.children.sort((a, b) => a.name.localeCompare(b.name));
		n.children.forEach(sortAndAggregate);
		n.total = n.books.length + n.children.reduce((s, c) => s + c.total, 0);
		n.read = n.books.filter((b) => b.status === "已读").length +
			n.children.reduce((s, c) => s + c.read, 0);
	};
	sortAndAggregate(root);

	// 顶层：有目录的按名排序；无目录的笔记放进「📁 仓库根目录」置顶。
	const top = root.children.sort((a, b) => a.name.localeCompare(b.name));
	const loose = root.books;
	if (loose.length) {
		top.unshift({
			name: "📁 仓库根目录",
			path: "", // 与全状态进度表按路径对齐时用 "" 代表仓库根目录
			books: loose,
			children: [],
			total: loose.length,
			read: loose.filter((b) => b.status === "已读").length,
		});
	}
	return top;
}

/** 取文件路径的目录部分（去掉文件名，末尾不含斜杠）。 */
function dirOf(path: string): string {
	const i = path.lastIndexOf("/");
	return i > 0 ? path.slice(0, i) : "";
}

/** 字数档位：复用看板视图的 WORD_BUCKETS 统一口径（6 档）。 */
function wordBucket(w: number): string {
	// WORD_BUCKETS 按 max 升序排列，找第一个 w <= max 的桶
	for (const b of WORD_BUCKETS) {
		if (w <= b.max) return b.label;
	}
	return WORD_BUCKETS[WORD_BUCKETS.length - 1].label; // 落入最大桶
}

/**
 * 在文件夹内按所选维度把书卡二级分组，返回有序分组（每组带标签与数量）。
 * - none：单组（不细分）。
 * - words：字数档。
 * - progress：仅对「在读」书卡有效；其它状态归入「不适用」。三档：刚开始读/在读过半/将要读完。
 * - rating：5★…1★ / 未评分（按插件维护的 `评分` 字段）。
 * - tags：按标签分桶；无标签归「未分类」（一篇多标签则进每个标签组，数量按实际书卡计）。
 * 注：阅读状态不在此处提供——书架本身已按 未读/在读/已读/绝版 四大层组织，二级再按状态拆分属重复。
 */
function groupBooksBy(
	books: BookItem[],
	dim: GroupBy,
	layer: LayerKey,
): { label: string; items: BookItem[] }[] {
	if (dim === "none") return [{ label: "全部", items: books }];

	if (dim === "words") {
		// 复用看板视图的 WORD_BUCKETS 统一 6 档口径
		const order = WORD_BUCKETS.map((b) => b.label);
		return order
			.map((lab) => ({ label: lab, items: books.filter((b) => wordBucket(b.words) === lab) }))
			.filter((g) => g.items.length > 0);
	}

	if (dim === "progress") {
		const order = ["刚开始读", "在读过半", "将要读完"];
		const groups = order
			.map((lab) => ({ label: lab, items: books.filter((b) => b.progress === lab) }))
			.filter((g) => g.items.length > 0);
		// 进度仅对在读有效；非在读（或未填进度）归「不适用」。
		const na = books.filter((b) => b.status !== "在读" || !b.progress);
		if (na.length) groups.push({ label: "不适用", items: na });
		return groups;
	}

	if (dim === "rating") {
		const groups: { label: string; items: BookItem[] }[] = [];
		for (let r = 5; r >= 1; r--) {
			const items = books.filter((b) => b.rating === r);
			if (items.length) groups.push({ label: `${r}★`, items });
		}
		const unrated = books.filter((b) => b.rating === 0);
		if (unrated.length) groups.push({ label: "未评分", items: unrated });
		return groups;
	}

	if (dim === "priority") {
		const groups: { label: string; items: BookItem[] }[] = [];
		const prio = books.filter((b) => b.dates.priority === "优先");
		if (prio.length) groups.push({ label: "优先", items: prio });
		const normal = books.filter((b) => b.dates.priority === "普通");
		if (normal.length) groups.push({ label: "普通", items: normal });
		const na = books.filter((b) => !b.dates.priority);
		if (na.length) groups.push({ label: "未设置", items: na });
		return groups;
	}

	if (dim === "overdue") {
		// 超期仅对在读有意义；非在读归入「不适用」。
		const groups: { label: string; items: BookItem[] }[] = [];
		const over = books.filter((b) => b.overdue);
		if (over.length) groups.push({ label: "超期", items: over });
		const notOver = books.filter((b) => !b.overdue);
		if (notOver.length) groups.push({ label: "未超期 / 不适用", items: notOver });
		return groups;
	}

	if (dim === "stalled") {
		// 久借仅对在读有意义；非在读归入「不适用」。
		const groups: { label: string; items: BookItem[] }[] = [];
		const stalled = books.filter((b) => b.stalled);
		if (stalled.length) groups.push({ label: `久借(≥${STALL_DAYS}天)`, items: stalled });
		const normal = books.filter((b) => !b.stalled);
		if (normal.length) groups.push({ label: "正常 / 不适用", items: normal });
		return groups;
	}

	if (dim === "idle") {
		// 久未动：未读/在读且长期未动；已读不算（已读完无需再催）。
		const groups: { label: string; items: BookItem[] }[] = [];
		const idle = books.filter((b) => b.idle);
		if (idle.length) groups.push({ label: `久未动(≥${IDLE_DAYS}天)`, items: idle });
		const normal = books.filter((b) => !b.idle);
		if (normal.length) groups.push({ label: "正常 / 不适用", items: normal });
		return groups;
	}

	// tags：按「顶级标签」聚合（嵌套第一层），一篇多顶级标签进每个组；无标签归「未分类」。
	const map = new Map<string, BookItem[]>();
	const push = (k: string, b: BookItem) => {
		const arr = map.get(k) ?? [];
		arr.push(b);
		map.set(k, arr);
	};
	for (const b of books) {
		if (!b.tags.length) {
			push("未分类", b);
		} else {
			// 取每个标签的顶级段（#AI/提示词 → AI），去重后分桶
			const tops = Array.from(new Set(b.tags.map((t) => t.replace(/^#/, "").split("/")[0])));
			tops.forEach((top) => push(top, b));
		}
	}
	return Array.from(map.entries())
		.map(([k, v]) => ({ label: k === "未分类" ? "未分类" : "#" + k, items: v }))
		.sort((a, b) => b.items.length - a.items.length);
}

/**
 * 把扁平标签列表按「/」层级折叠成树（嵌套展示，不再平铺所有子标签）。
 * 顶层节点展开可见子集；无子集的标签为叶子。
 */
interface TagNode { name: string; full: string; count: number; children: Map<string, TagNode>; }
function buildTagTree(tags: string[]): TagNode[] {
	const roots = new Map<string, TagNode>();
	for (const t of tags) {
		const parts = t.replace(/^#/, "").split("/").filter(Boolean);
		let level = roots;
		let acc = "";
		for (const p of parts) {
			acc = acc ? acc + "/" + p : p;
			let node = level.get(p);
			if (!node) {
				node = { name: p, full: acc, count: 0, children: new Map() };
				level.set(p, node);
			}
			level = node.children;
		}
	}
	const toArr = (m: Map<string, TagNode>): TagNode[] =>
		Array.from(m.values()).sort((a, b) => a.name.localeCompare(b.name));
	return toArr(roots);
}

/** 收集全库笔记标签并集，按出现频率排序，最多返回 12 个。 */
function collectAllTags(layer: classifyResult): string[] {
	const freq = new Map<string, number>();
	const scan = (arr: BookItem[]) => {
		for (const it of arr) {
			for (const t of it.tags) freq.set(t, (freq.get(t) ?? 0) + 1);
		}
	};
	scan(layer.unread);
	scan(layer.reading);
	scan(layer.read);
	return Array.from(freq.entries())
		.sort((a, b) => b[1] - a[1])
		.slice(0, 12)
		.map((e) => e[0]);
}


