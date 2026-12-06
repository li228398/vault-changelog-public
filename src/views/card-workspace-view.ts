import { ItemView, WorkspaceLeaf, TFile, Menu, setIcon, Platform, Notice } from "obsidian";
import type { Editor } from "obsidian";
import type VaultChangelog from "../main";
import { fmtCount } from "../ui/components";
import { logError } from "../ui/error-log-panel";
import { confirmAction } from "../ui/confirm";
import {
	getNoteTags,
	getReadingStatus,
	setReadingStatus,
	READING_START_FIELD,
	READING_PLAN_FIELD,
	isOverdue,
} from "../reading-status";
import { NumberedNoteModal } from "../ui/numbered-note-modal";
import { applyOrganize, type OrganizePlan } from "../commands/auto-organize";
import { FileSuggestModal } from "../commands/note-refactor";
import { executeOutlineMove } from "../commands/note-refactor-core";
import { BatchRenameModal } from "../ui/batch-rename-modal";
import { buildFolderTree, buildTagTree, filterNavTree, uniqueVaultPath, type NavNode } from "../core/card-nav";
import { openBulkPropsFor } from "../ui/bulk-props-modal";
import { runBulkAction, promptText } from "../ui/prop-bulk-actions";
import { NoteRefactorOutlineModal } from "../commands/note-refactor-outline-modal";
import { RefactorOutlinePanel } from "../ui/refactor-outline-panel";
import { markIncomplete } from "../core/incomplete-mark";
import { formatWords } from "../core/explorer-stats";
import { sumNet } from "../utils/agg";
import { monthKey, dateKey } from "../utils/date";
import type { CardBoxSettings } from "../settings";
import { CW_NAV_SECTIONS } from "../settings";
import {
	filterBySource,
	sortCards,
	groupCards,
	normFolderPath,
	collapseKeepKeys,
	readingDateBuckets,
	fileDateBuckets,
	topFolderGroups,
	itemPathsForTag,
	itemPathsForProp,
	itemPathsForPropValue,
	tagSubtreeCounts,
	selectionNavKeys,
	sortPropValues,
	matchesSource,
	USAGE_RECENT_DAYS,
	type CardItem,
	type CardSource,
	type SourceKind,
	type SortField,
	type SortDir,
	type GroupDim,
} from "../core/card-source";
import {
	ContentCache,
	splitTerms,
	matchQuery,
	countHits,
	findSnippets,
} from "../core/search-scan";
import { loadSearchCache } from "../core/search-cache-store";
import {
	loadStarBlocks,
	loadHeadingBookmarks,
	loadWaypointsCached,
	loadWaypointCache,
	saveWaypointCache,
	PLUGIN_LINK_LABEL,
	HIGHLIGHT_PLUGIN_ID,
	OUTLINE_PLUGIN_ID,
	isPluginEnabled,
	type PluginLinkItem,
	type PluginLinkKind,
	type WaypointCache,
} from "../core/plugin-links";
import { swallow } from '../core/swallow'

export const CARD_WORKSPACE_VIEW_TYPE = "vault-changelog-card-workspace";

/** 执行本插件命令的前缀（与 ui/modal-catalog.ts 同一口径）。 */
const CMD_PREFIX = "vault-changelog:";

/**
 * 分区头「跳转到对应视图」：分区 id → 命令 id。
 * 只登记**有独立视图可去**的分区；没有对应视图的（文件夹/收藏/卡片盒）不显示入口，
 * 避免给一个点了没反应的按钮。第 3 期起往里补 reading/task/incomplete/recent。
 */
const SECTION_JUMP: Record<string, string> = {
	reading: "open-bookshelf",
	tag: "open-tag-tree",
	task: "open-task-center",
	recent: "open-changelog-log",
	// incomplete: "open-incomplete-notes"
};

/**
 * 卡片工作台（P1 骨架）——左侧「导航树」+ 右侧「卡片流」，参考 Obsidian Card Workspace 的范式。
 *
 * 本版（②）目标：跑通"选来源 → 出卡片"的主干，并把 A/B 的使用轨迹接进来。
 * 暂未做（后续 ③④⑤）：卡片摘要、虚拟化、更多菜单全套、批量模式、收藏/卡片盒/双链分区。
 */
export class CardWorkspaceView extends ItemView {
	private plugin: VaultChangelog;
	private rootEl: HTMLElement | null = null;
	private items: CardItem[] = [];
	/** 文件夹聚合缓存（items 变化时置空重建，见 folderAgg()）。 */
	private folderAggCache: Map<string, FolderAgg> | null = null;
	/**
	 * 卡片索引缓存。`buildItems()` 要遍历全库（896 篇 × 读 frontmatter/标签/未完成/用量
	 * + 全量反查 resolvedLinks），而**展开折叠 / 换排序 / 切分区这些纯 UI 操作根本不需要它**——
	 * 此前每次 render 都重建一遍，是大库"点一下就卡"的主因。
	 * 现在只有数据真变了（vault 事件 / 显式 invalidate）才重建。
	 */
	private itemsCache: CardItem[] | null = null;
	private itemsDirty = true;
	private itemsBuiltAt = 0;
	/**
	 * 导航树 / 标签计数 / 属性聚合的缓存，键都是 `items` 的**引用**：
	 * 只有索引重建时 items 才会换新数组，折叠、筛选、切排序都不该重算这些东西。
	 */
	private folderTreeCache: { items: CardItem[]; tree: NavNode[] } | null = null;
	private tagTreeCache: { items: CardItem[]; tree: NavNode[] } | null = null;
	private tagCountsCache: { items: CardItem[]; map: Map<string, number> } | null = null;
	private propAggCache: {
		items: CardItem[];
		map: Map<string, { files: number; vals: Map<string, number> }>;
	} | null = null;
	/** 建缓存时的用量数据版本：用量变了（打开笔记等）就精准重建，不靠时间兜底。 */
	private itemsUsageVersion = -1;
	/**
	 * 缓存安全网：万一还有别的数据源在变却没标脏，超过此时长首次渲染就自愈重建。
	 * 设 120s —— 主要漏项（用量）已由 itemsUsageVersion 精准覆盖，这里只兜底。
	 */
	private static readonly ITEMS_TTL = 120_000;
	/** 顶部统计栏「本月净变动」；null = 未取到。异步取，与文件浏览器同口径。 */
	private monthNet: number | null = null;
	private monthNetAt = 0;
	private monthNetBusy = false;
	/** 当前来源（默认全库）。 */
	private source: CardSource = { kind: "all" };
	private sortField: SortField = "mtime";
	private sortDir: SortDir = "desc";
	private groupDim: GroupDim = "none";
	/** 折叠的导航节点 key（双链默认折叠：它要现算反链，展开才付代价）。 */
	private collapsed = new Set<string>(["links"]);
	/**
	 * 移动端：是否在二级页（卡片流）。**默认 true**（打开视图即显示卡片流）：
	 * 旧版默认 false，移动端一打开就是「左导航 + 右空白」，半屏浪费；
	 * 且点「← 导航」返回时 main 被 display:none，同样留一片空白（用户 2026-10-13 截图反馈）。
	 * 现在导航在移动端是**覆盖层**（见 styles.css `.vc-cw.is-mobile .vc-cw-nav`）：
	 * 要看导航时它整屏盖在卡片流上，不存在「另一半空白」。
	 */
	private mobileDetail = true;
	/**
	 * 单面板模式：只显示导航或卡片之一（用户手动选择，持久化）。
	 * 窄侧栏下两块并排会把双方都挤扁——参考插件就是只显示一个面板，
	 * 顶部给一个「展开导航栏」按钮来回切（用户 2026-10-12 截图反馈）。
	 */
	private navCollapsed = false;
	/**
	 * 「展开到文件」的文件夹集合（**逐文件夹**）。
	 * 与 `collapsed` 分开是有意的：全局展开/折叠一律不碰它，
	 * 否则一次「展开全部」会把全库文件铺出来，导航直接卡死（用户 2026-10-23 明确约束）。
	 */
	private folderShowFiles = new Set<string>();
	/** 最近一次菜单弹出的位置，供文件夹右键的「更多…」子菜单接着弹。 */
	private lastMenuAt = { x: 100, y: 100 };
	/** 本次渲染预计算：文件夹 → 直属笔记 / 其中被选中的笔记。 */
	private navFolderFiles = new Map<string, CardItem[]>();
	private navFolderSelected = new Map<string, CardItem[]>();

	/** 折叠状态落盘的合并定时器（见 persistCollapsed）。 */
	private persistTimer: number | null = null;
	/** 「选中后自动展开所在区域」的防抖定时器。 */
	private revealTimer: number | null = null;
	/** 订阅其它面板的折叠变化（插件级广播）。 */
	private collapsedUnsub: (() => void) | null = null;
	private closed = false;
	private renderTimer: number | null = null;
	/** 本 leaf 是否为当前活动 leaf 的边沿记录（active-leaf-change 去抖，P1 修复）。 */
	private wasActiveLeaf = true;
	/** 摘要缓存（path → 摘要文本），避免重复读盘。 */
	private excerptCache = new Map<string, string>();
	/** 当前卡片流容器 + 分片渲染进度（大库只先画前几屏，滚动到底再续）。 */
	private flowEl: HTMLElement | null = null;
	private renderList: RenderEntry[] = [];
	/** 本次渲染用的分组维度（已选清单强制 "source"，组头据此加「来自」前缀）。 */
	private renderDim: GroupDim = "none";
	private rendered = 0;
	/** 当前可见顺序（path），供 Shift 连选用。 */
	private visibleOrder: string[] = [];
	/** 渲染出的卡片元素（path → el），批量切换时就地改状态、不整表重建。 */
	private cardEls = new Map<string, HTMLElement>();
	/** 批量模式 + 已选（跨范围保留）+ 只显示已选（「返回已选」）。 */
	private batchMode = false;
	private selected = new Set<string>();
	/**
	 * 每篇是在**哪个范围**选的（path → 来源名，如「文件夹:收件箱」「#标签」）。
	 * 用户 2026-10-14：跨范围选完回导航再选别处，看不到「哪些区域已经有被选择的了」
	 * —— 已选模式下卡片 meta 显示这个来源（只上溯一级）。
	 */
	/**
	 * 已选条目「在哪选的」记录：path → 来源。用户 2026-10-14 要求三件事都用它：
	 *  ① 每张卡 meta 首位显示来源（只上溯一级，`top`）；
	 *  ② 已选清单**按来源分组**（组键就是 `top`）；
	 *  ③ 在来源树（文件夹 / 标签）对应节点上挂「✓N」（`kind`+`value` 精确定位节点）。
	 * 没有记录的（旧数据 / 非树来源）退回父文件夹一级。
	 */
	private selectedFrom = new Map<string, SelSource>();

	/** 取当前范围作为「已选来源」的记录（文件夹/标签只上溯一级）。 */
	private currentSelSource(): SelSource {
		const kind = this.source.kind;
		const value = this.source.value ?? "";
		if (kind === "folder") {
			return { kind, value, top: value ? value.split("/")[0] : "库根" };
		}
		if (kind === "tag") {
			return { kind, value, top: value ? value.split("/")[0] : "无标签" };
		}
		return { kind, value, top: this.scopeLabel() };
	}

	/** 已选条目的来源展示名（只上溯一级；无记录退回父文件夹一级）。 */
	private selSourceTop(it: CardItem): string {
		const rec = this.selectedFrom.get(it.path);
		if (rec) return rec.top;
		return it.folder ? it.folder.split("/")[0] : "库根";
	}

	/**
	 * 已选条目按「来源节点」的分布（folder=文件夹路径 / tag=标签路径）。
	 * 已选不只是能看清单——还要能在来源树上看出"这些是哪几棵树上摘的"（用户 2026-10-14）。
	 */
	private selTreeCounts(kind: "folder" | "tag"): Map<string, number> {
		const m = new Map<string, number>();
		if (this.selected.size === 0) return m;
		for (const [path, s] of this.selectedFrom) {
			if (s.kind !== kind || !s.value) continue;
			// 兜底：selectedFrom 可能与 selected 漂移（历史数据 / 漏删），以 selected 为准
			if (!this.selected.has(path)) continue;
			m.set(s.value, (m.get(s.value) ?? 0) + 1);
		}
		return m;
	}
	private onlySelected = false;
	private selectAnchor: string | null = null;
	/** 当前应用的卡片盒 id（决定手动增删与"已在此盒中"标记）。 */
	private activeBoxId: string | null = null;
	/** 双链模式：出链 / 反链（基于当前打开的笔记）。 */
	private linkMode: "out" | "back" | null = null;
	private linkPaths = new Set<string>();
	private linkCacheKey: string | null = null;
	private linkCacheOut: string[] = [];
	private linkCacheBack: string[] = [];
	/**
	 * 三插件联动分区：当前选中的来源（star=星标高亮块 / bookmark=收藏大纲 / waypoint=阅读路标）。
	 * 与 linkMode（双链）互斥：pick() 会同时清掉另一套。
	 */
	private pluginLinkKind: PluginLinkKind | null = null;
	/** 各来源的条目缓存（加载一次即缓存；数据变化时整体清空）。 */
	private pluginLinkCache = new Map<PluginLinkKind, CardItem[]>();
	private pluginLinkLoading: PluginLinkKind | null = null;
	/** 阅读路标的落盘缓存（mtime 增量：重启后只扫变过的文件，不再每次全库读正文）。 */
	private waypointCache: WaypointCache | null = null;
	/** 联动预热进行中（打开视图即后台加载三个源，点开行就是秒出）。 */
	private linkPreheatBusy = false;
	/** 联动加载代际：每次 applyPluginLink 自增，过期请求直接作废（P1 修复）。 */
	private linkLoadToken = 0;
	/** 预热延时器：2.5s 后才真正开跑（先让首屏渲染完，避免开视图即卡）。 */
	private preheatTimer: number | null = null;
	/** 预热被取消（视图关闭 / 用户关掉开关）：加载循环下一步自行退出。 */
	private preheatCancelled = false;
	/** 「重构模式」：在主区直接嵌「笔记重构（大纲视图）」面板（不用开模态、不用关视图）。 */
	private refactorFile: TFile | null = null;
	private refactorPanel: RefactorOutlinePanel | null = null;
	/** 面板宿主元素：跨重渲染**复用同一对象**，保住勾选/折叠/范围模式（2026-10-12 用户要求）。 */
	private refactorHost: HTMLElement | null = null;
	/**
	 * 第 6 期：正文搜索 —— **按需扫描 + 内容 LRU 缓存 + 落盘缓存，不建倒排索引**。
	 * 实测依据（search-scan.ts / search-scan-bench.test.ts）：全库 83.6MB 原生扫描约 0.11s，
	 * 而全量 bigram 倒排外推约 5GB（本插件自己的 2-gram 版实测更要 14.6GB）→ 倒排路线不可行。
	 * 真正的成本是"把正文读进内存"，所以用 ContentCache（mtime 失效）+ 落盘缓存解决。
	 */
	private contentCache = new ContentCache();
	/** 当前搜索词（空=未搜）。改变即重渲染。 */
	private searchQuery = "";
	/** 本次搜索命中信息（path → 标题/正文命中数 + 首个命中位置），供卡片徽标/片段/直达用。 */
	private searchResults = new Map<string, { titleHits: number; bodyHits: number; firstPos: number }>();
	/** 当前搜索的完整匹配集 + 相关性排序（两阶段搜索共享，避免异步结果与列表脱节）。 */
	private searchMatched: Set<string> | null = null;
	private searchOrder: string[] = [];
	/** 正文扫描轮次标记：换词 / 关视图时作废在飞的那一轮，避免旧结果覆盖新结果。 */
	private searchScanToken = 0;
	/** 落盘缓存节流保存的定时器。 */
	/** 搜索历史（最近在前，最多 10 条），持久化。 */
	private searchHistory: string[] = [];
	/** 第 4 期：导航筛选词（按名称过滤文件夹/标签树）。 */
	private navFilter = "";
	/** 第 4 期：正在拖拽的文件夹路径（拖拽移动用）。 */
	private dragFolder: string | null = null;
	/** 搜索历史 datalist 的 id（逐实例唯一：主区与侧栏可能同时开着两个工作台）。 */
	private readonly histId = `vc-cw-search-hist-${Math.random().toString(36).slice(2, 8)}`;
	/**
	 * 用户**已输入但尚未提交**（防抖未到）的搜索词 / 筛选词。
	 * 打字过程中若有别的原因触发 render（如文件变更），输入框的 value 会被重置回已提交值，
	 * 正在输入的内容就凭空消失 —— 所以重绘时优先用 draft。
	 */
	private searchDraft: string | null = null;
	private navFilterDraft: string | null = null;
	/**
	 * 从导航区「搜文件」结果里定位到的笔记：切到它所在文件夹后，这张卡要**高亮**。
	 * 只高亮一张、且不塌缩范围（范围仍是整个文件夹，卡片区还能继续搜内容）。
	 */
	private focusPath: string | null = null;
	/** 需要滚动一次的笔记（滚完即清，避免之后每次重绘都把用户拽回原位）。 */
	private pendingScrollPath: string | null = null;

	constructor(leaf: WorkspaceLeaf, plugin: VaultChangelog) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return CARD_WORKSPACE_VIEW_TYPE;
	}
	getDisplayText(): string {
		return "卡片工作台";
	}
	getIcon(): string {
		return "layout-grid";
	}

	async onOpen(): Promise<void> {
		this.closed = false;
		// 预热取消标志复位：onClose 里置过 true，不复位的话该实例再打开时联动预热永远不跑
		this.preheatCancelled = false;
		this.navCollapsed = this.plugin.settings.cwNavCollapsed === true;
		// 折叠状态跨会话保留：用插件级**共享集合**（空数组是合法状态，表示"全展开"）。
		// 各面板各持副本会导致后写覆盖先写，所以统一拿同一份实例。
		this.collapsed = this.plugin.sharedCollapsedSet();
		this.collapsedUnsub = this.plugin.onCollapsedChanged(() => {
			if (!this.closed) this.renderNavOnly();
		});
		this.searchHistory = [...(this.plugin.settings.cwSearchHistory ?? [])];
		// 大库优化：把上次落盘的正文缓存灌进来，首轮搜索就不必逐篇读盘
		void this.loadSearchDiskCache();
		const container = this.containerEl.children[1] as HTMLElement;
		container.empty();
		this.rootEl = container.createDiv({ cls: "vc-cw" });
		// 数据变更要**同时**标脏索引（否则会一直显示缓存的旧数据）+ 排一次重渲染
		const onDataChange = () => {
			this.invalidateItems();
			this.schedule();
		};
		this.registerEvent(this.app.metadataCache.on("changed", onDataChange));
		this.registerEvent(this.app.vault.on("delete", onDataChange));
		this.registerEvent(this.app.vault.on("rename", onDataChange));
		this.registerEvent(this.app.vault.on("create", onDataChange));
		// 用量数据在"打开笔记"时变化，而它没有专门事件。切回本视图时主动标脏 + 重渲染，
		// 让「今日读过 / 工作轨迹」立刻反映 —— 只在视图可见时做，切走时（正在读笔记）不折腾。
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", () => {
				// 两个条件都要满足（2026-10-14 P1 修复）：① 本视图可见；② **本 leaf 就是
				// 当前活动 leaf**。原先只判①——侧栏开着工作台、用户在编辑区来回切笔记，
				// 每次切换都触发一次全库索引重建（getMarkdownFiles × frontmatter/反链），
				// 大库上就是持续卡顿。离开本视图再回来时，走下面 else 分支的边沿检测。
				const leaf = this.app.workspace.activeLeaf;
				if (leaf === this.leaf) {
					this.wasActiveLeaf = true;
					if (!(this.containerEl as { isShown?: () => boolean }).isShown?.()) return;
					this.invalidateItems();
					this.schedule();
					return;
				}
				if (this.wasActiveLeaf) {
					// 本视图刚被切走：标一次脏，等用户切回来时按边沿刷新（见下）
					this.wasActiveLeaf = false;
					this.invalidateItems();
				}
			}),
		);
		this.render();
		// 容器宽度跨过单面板阈值时必须重算：窗口/侧栏拉窄后不会自动重渲染，
		// 否则两块一直并排、被挤成各几十像素（用户 2026-10-23 截图）。
		if (typeof ResizeObserver !== "undefined") {
			let raf = 0;
			this.sizeObserver = new ResizeObserver(() => {
				if (raf) window.cancelAnimationFrame(raf);
				raf = window.requestAnimationFrame(() => {
					raf = 0;
					if (this.closed || !this.rootEl) return;
					if (this.isNarrow() !== this.narrowApplied) this.render();
				});
			});
			this.sizeObserver.observe(container);
		}
		// 首帧补测：视图刚挂载时 clientWidth 可能还是 0，判不出窄栏
		window.requestAnimationFrame(() => {
			if (this.closed || !this.rootEl) return;
			if (this.isNarrow() !== this.narrowApplied) this.render();
		});
		// 三插件联动后台预热（星标/收藏读小 JSON、路标 mtime 增量）——点开行即秒出
		this.preheatPluginLinks();
	}

	async onClose(): Promise<void> {
		this.closed = true;
		this.clearTimers();
		this.sizeObserver?.disconnect();
		this.sizeObserver = null;
		this.collapsedUnsub?.();
		this.collapsedUnsub = null;
		// 关视图前把还在合并窗口里的折叠状态补写一次，别丢掉最后一次点击
		if (this.persistTimer !== null) this.flushCollapsed();
		this.refactorPanel?.destroy();
		this.refactorPanel = null;
		this.refactorHost = null;
		this.refactorFile = null;
		this.rootEl = null;
	}

	/** 收掉所有定时器与后台任务（2026-10-14 P2：原先漏了 search/navFilter/cacheSave 三个）。 */
	private clearTimers(): void {
		if (this.renderTimer !== null) {
			window.clearTimeout(this.renderTimer);
			this.renderTimer = null;
		}
		if (this.searchTimer !== null) {
			window.clearTimeout(this.searchTimer);
			this.searchTimer = null;
		}
		if (this.navFilterTimer !== null) {
			window.clearTimeout(this.navFilterTimer);
			this.navFilterTimer = null;
		}
		if (this.revealTimer !== null) {
			window.clearTimeout(this.revealTimer);
			this.revealTimer = null;
		}
		if (this.propFilterTimer !== null) {
			window.clearTimeout(this.propFilterTimer);
			this.propFilterTimer = null;
		}
		if (this.persistTimer !== null) {
			window.clearTimeout(this.persistTimer);
			this.persistTimer = null;
		}
		// 视图关了就别再后台读盘（星标分片 / 全库正文），取消预热
		this.cancelPreheat();
	}

	private schedule(): void {
		if (this.renderTimer !== null) window.clearTimeout(this.renderTimer);
		this.renderTimer = window.setTimeout(() => {
			this.renderTimer = null;
			this.render();
		}, 300);
	}

	// ── 数据 ──

	private buildItems(): CardItem[] {
		const app = this.plugin.app;
		// 被引次数（反链数）：一次性反查 resolvedLinks
		const refs = new Map<string, number>();
		const resolved = app.metadataCache.resolvedLinks;
		for (const src of Object.keys(resolved)) {
			for (const tgt of Object.keys(resolved[src])) refs.set(tgt, (refs.get(tgt) ?? 0) + 1);
		}
		const cfg = this.plugin.settings.incompleteNotes;
		const out: CardItem[] = [];
		for (const f of app.vault.getMarkdownFiles()) {
			try {
				const tags = getNoteTags(app, f);
				const words = this.plugin.wordScanner?.get(f.path) ?? 0;
				const mark = cfg ? markIncomplete({ path: f.path, words, tags }, cfg) : null;
				const fm = app.metadataCache.getFileCache(f)?.frontmatter ?? {};
				const readingStatus = getReadingStatus(app, f);
				const props: Record<string, string[]> = {};
				for (const [k, v] of Object.entries(fm)) {
					props[k] = Array.isArray(v) ? v.map((x) => String(x)) : [String(v)];
				}
				out.push({
					path: f.path,
					title: f.basename,
					folder: normFolderPath(f.parent?.path ?? ""),
					mtime: f.stat?.mtime ?? 0,
					ctime: f.stat?.ctime ?? 0,
					words,
					readingStatus: readingStatus,
					read: readingStatus === "已读",
					startDate: String(fm[READING_START_FIELD] ?? ""),
					planDate: String(fm[READING_PLAN_FIELD] ?? ""),
					overdue: isOverdue(String(fm[READING_PLAN_FIELD] ?? "")),
					incompletePct: mark && mark.incomplete ? mark.pct : -1,
					taskTotal: 0,
					taskOpen: 0,
					tags,
					refs: refs.get(f.path) ?? 0,
					props,
					usageCount: this.plugin.usage?.count(f.path) ?? 0,
					usageLast: this.plugin.usage?.lastOpen(f.path) ?? 0,
					usageToday: this.plugin.usage?.todayCount(f.path) ?? 0,
				});
			} catch (e) {
				logError("card-workspace", `${f.path}: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
		return out;
	}

	/** 当前范围的卡片（未加排序、未加搜索）——搜索与计数共用，保证两者口径一致。 */
	private rangeItems(): CardItem[] {
		let items: CardItem[];
		// ⚠️ 分支优先级必须与 scopeLabel() **完全一致**（2026-10-14 P0：两处原先相反，
		// 导致「标题写已选、数据是星标块」这类串台）。顺序：已选 > 联动 > 双链 > 常规来源。
		if (this.onlySelected) {
			items = this.items.filter((i) => this.selected.has(i.path));
		} else if (this.pluginLinkKind) {
			// 三插件联动：范围就是对方插件的那批条目（与已选/卡片盒/双链互斥，选它即退出其余）
			items = this.pluginLinkCache.get(this.pluginLinkKind) ?? [];
		} else if (this.linkMode) {
			items = this.items.filter((i) => this.linkPaths.has(i.path));
		} else {
			items = filterBySource(this.items, this.source);
		}
		// 卡片盒：手动加入的并进来、手动移出的排掉
		const box = this.activeBox();
		if (box) {
			const removed = new Set(box.removed);
			items = items.filter((i) => !removed.has(i.path));
			const have = new Set(items.map((i) => i.path));
			for (const it of this.items) {
				if (box.added.includes(it.path) && !have.has(it.path)) items.push(it);
			}
		}
		return items;
	}

	/** 当前范围内的笔记总数（不含搜索过滤），用于「命中 N / 范围内 M」。 */
	private rangeCount(): number {
		return this.rangeItems().length;
	}

	private visibleItems(): CardItem[] {
		const items = this.rangeItems();
		if (!this.searchQuery) return sortCards(items, this.sortField, this.sortDir);
		// 搜索：命中集与排序由两阶段搜索维护（①同步标题命中 → ②异步正文补全并入）。
		// 重渲染时直接按那份状态取，**不重新过滤** —— 否则②扫完的结果会在下一次 render 时被丢掉。
		// searchMatched 为 null = 需要（重）跑一轮搜索（换了搜索词、或换了范围）。
		if (!this.searchMatched) return this.applySearch(items);
		const order = new Map(this.searchOrder.map((p, i) => [p, i]));
		return items
			.filter((i) => this.searchMatched!.has(i.path))
			.sort((a, b) => (order.get(a.path) ?? 0) - (order.get(b.path) ?? 0));
	}

	/**
	 * 第 6 期：把当前范围按搜索词过滤 + 相关性排序。**两阶段**：
	 *  ① 同步先出标题/文件名匹配（0 延迟，用户立刻看到东西）；
	 *  ② 异步扫正文补全（AND 召回），完成后把正文命中也并入匹配集再重渲染。
	 * 匹配集与排序存在 `searchMatched` / `searchOrder` 上，两个阶段共用同一份状态，
	 * 不会出现"列表和徽标对不上"。
	 */
	private applySearch(items: CardItem[]): CardItem[] {
		const q = this.searchQuery.trim();
		this.searchResults.clear();
		this.searchMatched = new Set<string>();
		this.searchOrder = [];

		// ── ① 同步：标题 / 文件名 ──
		const first: Array<{ it: CardItem; score: number }> = [];
		const lower = q.toLowerCase();
		for (const it of items) {
			const n = countHits(it.title, [q]) + (it.path.toLowerCase().includes(lower) ? 1 : 0);
			if (n <= 0) continue;
			this.searchMatched.add(it.path);
			this.searchResults.set(it.path, { titleHits: n, bodyHits: 0, firstPos: -1 });
			first.push({ it, score: n * 3 }); // 标题权重 ×3
		}
		first.sort((a, b) => b.score - a.score);
		this.searchOrder = first.map((x) => x.it.path);

		// ── ② 异步：正文扫描 ──
		const terms = splitTerms(q);
		if (terms.length > 0) void this.runBodyScan(items, terms);
		return first.map((x) => x.it);
	}

	/**
	 * 异步扫正文：逐篇取内容（ContentCache → cachedRead），AND 判定 + 计数。
	 * 并发受控（每批 4 篇）且可取消：换搜索词即自增 token，在飞的那一轮直接丢弃。
	 */
	private async runBodyScan(items: CardItem[], terms: string[]): Promise<void> {
		const token = ++this.searchScanToken;
		const CONC = 4;
		const bodyHits = new Map<string, { bodyHits: number; firstPos: number }>();
		for (let i = 0; i < items.length; i += CONC) {
			if (token !== this.searchScanToken || this.closed) return;
			const batch = items.slice(i, i + CONC);
			await Promise.all(
				batch.map(async (it) => {
					const body = await this.readContent(it.path);
					if (body === null) return;
					if (!matchQuery(body, terms, "all")) return; // AND 召回
					bodyHits.set(it.path, {
						bodyHits: countHits(body, terms),
						firstPos: firstHitPos(body, terms),
					});
				}),
			);
		}
		if (token !== this.searchScanToken) return;

		// 并入匹配集（保留①的标题命中），按「标题×3 + 正文」重排
		for (const [p, h] of bodyHits) {
			const prev = this.searchResults.get(p);
			if (prev) {
				prev.bodyHits = h.bodyHits;
				prev.firstPos = h.firstPos;
			} else {
				this.searchResults.set(p, { titleHits: 0, bodyHits: h.bodyHits, firstPos: h.firstPos });
			}
			this.searchMatched?.add(p);
		}
		const byPath = new Map(items.map((i) => [i.path, i]));
		this.searchOrder = [...(this.searchMatched ?? [])]
			.map((p) => byPath.get(p))
			.filter((x): x is CardItem => !!x)
			.sort((a, b) => scoreOf(this.searchResults.get(b.path)) - scoreOf(this.searchResults.get(a.path)))
			.map((i) => i.path);
				// 01-7：卡片工作台不再写全库缓存（它只扫当前书架，会把整库覆盖成子范围）。
		if (this.searchQuery) {
			this.render();
			// 扫描完成也会重渲染，同样要把焦点还给搜索框（P0 失焦的残留路径）
			this.refocusInput(".vc-cw-search-input", this.searchQuery.length);
		}
	}

	/** 取一篇正文：先 ContentCache（mtime 失效），未命中再 cachedRead 并回填。 */
	private async readContent(path: string): Promise<string | null> {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) return null;
		const hit = this.contentCache.get(path, file.stat.mtime);
		if (hit !== null) return hit;
		try {
			const body = await this.app.vault.cachedRead(file);
			this.contentCache.set(path, file.stat.mtime, body);
			return body;
		} catch {
			return null;
		}
	}

	/** 把落盘缓存灌进 ContentCache（打开视图时调一次）。 */
	private async loadSearchDiskCache(): Promise<void> {
		if (!this.plugin.settings.cwRepoOptimize) return;
		const files = await loadSearchCache(this.app.vault.adapter);
		for (const [path, entry] of Object.entries(files)) {
			this.contentCache.set(path, entry[0], entry[1]);
		}
	}

	// ── 渲染 ──

	/** 数据变更时调用：下次 render 重建卡片索引。vault 事件 / 设置变更 / 写入属性后都要调。 */
	private invalidateItems(): void {
		this.itemsDirty = true;
	}

	private render(): void {
		if (this.closed || !this.rootEl) return;
		try {
			// 只有数据真变了才重建索引；纯 UI 操作（展开折叠 / 换排序 / 切分区）直接复用缓存。
			// 三个失效条件：① 显式标脏 ② 用量数据版本变了（打开笔记等）③ TTL 兜底。
			const uv = this.plugin.usage?.dataVersion ?? 0;
			if (
				this.itemsDirty ||
				!this.itemsCache ||
				uv !== this.itemsUsageVersion ||
				Date.now() - this.itemsBuiltAt > CardWorkspaceView.ITEMS_TTL
			) {
				this.itemsCache = this.buildItems();
				this.itemsBuiltAt = Date.now();
				this.itemsUsageVersion = uv;
				this.itemsDirty = false;
				this.folderAggCache = null; // 聚合依赖 items，一并失效
			}
			// 兜底：万一本轮 buildItems 抛异常（上面 catch 会记日志），沿用上一次的 items，不置空
			if (this.itemsCache) this.items = this.itemsCache;
			void this.refreshMonthNet();
			this.doRender();
		} catch (e) {
			logError("card-workspace", e instanceof Error ? e.message : String(e));
		}
	}

	private doRender(): void {
		// 重构面板内部有状态（勾选 / 折叠 / 范围模式）。切导航分区、排序、勾选等触发的
		// 重渲染**不销毁面板**：root.empty() 只是让它的 host 脱离文档，对象与子树都还在，
		// renderRefactor 会把同一个 host 重新挂回新的 main —— 用户勾了一半的选区就不会被清空。
		// 只有「退出重构模式 / 换目标文件 / 关闭视图」才真正销毁（面板持 document 监听）。
		if (!this.refactorFile) this.destroyRefactor();
		const root = this.rootEl!;
		// 展开/折叠、切分区、改排序等都会走到这里整树重渲染。而 `root.empty()` 会把
		// 滚动容器**连 DOM 一起销毁**，于是 scrollTop 归零 —— 用户在长列表里点开一个
		// 文件夹/标签，画面就整段跳回顶部，「刚才看到哪了」直接丢了。
		// 所以：先把各滚动容器的 scrollTop 记下来，重画完原样放回。
		const scroll = this.captureScroll(root);
		root.empty();
		const mobile = Platform.isMobile;
		const narrow = this.isNarrow();
		this.narrowApplied = narrow;
		root.toggleClass("is-mobile", mobile);
		root.toggleClass("is-narrow", narrow);
		root.toggleClass("is-detail", mobile && this.mobileDetail);
		root.toggleClass("is-fullnames", this.plugin.settings.cwFullNames === true);
		root.toggleClass("is-nav-collapsed", this.effectiveNavCollapsed());
		// 第 4 期：导航宽度（可拖拽；单面板/窄栏/移动端不显示拖拽条）
		root.style.setProperty("--vc-cw-nav-w", `${this.plugin.settings.cwNavWidth || 240}px`);
		this.renderNav(root, mobile);
		if (!this.effectiveNavCollapsed() && !mobile && !narrow) {
			const rz = root.createDiv({ cls: "vc-cw-resizer" });
			this.attachNavResizer(rz);
		}
		this.renderMain(root, mobile);
		this.wireNavKeyboard(root);
		this.restoreScroll(root, scroll);
		this.scrollToFocus();
	}

	/**
	 * 只重绘**导航列**（展开/折叠、分区筛选、属性加删）。
	 *
	 * 为什么：这些操作只影响导航树，但原来都走 `doRender()` —— `root.empty()` 会把
	 * 整棵导航 + 全部卡片重建一遍，长列表下就是"点一下卡一下"。
	 * 这里新导航在**离线节点**里画好，再原地替换旧节点；卡片流、滚动位置、事件全部不碰。
	 * 结构异常（找不到 nav）时退回全量渲染，保证不会渲染出半个界面。
	 */
	private renderNavOnly(): void {
		const root = this.rootEl;
		if (!root) return;
		const old = root.querySelector<HTMLElement>(":scope > .vc-cw-nav");
		const main = root.querySelector<HTMLElement>(":scope > .vc-cw-main");
		if (!old || !main) {
			this.render();
			return;
		}
		const scroll = old.querySelector<HTMLElement>(".vc-cw-nav-sections")?.scrollTop ?? 0;
		const holder = document.createElement("div");
		this.renderNav(holder, Platform.isMobile);
		const next = holder.firstElementChild as HTMLElement | null;
		if (!next) {
			this.render();
			return;
		}
		root.toggleClass("is-nav-collapsed", this.effectiveNavCollapsed());
		old.replaceWith(next);
		this.wireNavKeyboard(next);
		// 折叠/窄栏状态变了 → 拖拽条要跟着增删（否则出现 5px 死区或拖不了）
		const needRz = !this.effectiveNavCollapsed() && !Platform.isMobile && !this.isNarrow();
		const rz = root.querySelector<HTMLElement>(":scope > .vc-cw-resizer");
		if (needRz && !rz) {
			const el = root.createDiv({ cls: "vc-cw-resizer" });
			this.attachNavResizer(el);
			root.insertBefore(el, next.nextSibling);
		} else if (!needRz && rz) {
			rz.remove();
		}
		const secs = next.querySelector<HTMLElement>(".vc-cw-nav-sections");
		if (secs && scroll > 0) secs.scrollTop = scroll;
	}

	/**
	 * 定位滚动：把「从导航区搜文件点进来的那张卡」滚进视野。
	 * 卡片是分片渲染的，目标可能还没画出来 —— 这里按需续批，但**封顶 400 条**避免大库卡死。
	 */
	private scrollToFocus(): void {
		const path = this.pendingScrollPath;
		if (!path) return;
		this.pendingScrollPath = null; // 只滚一次
		const idx = this.renderList.findIndex((e) => e.item?.path === path);
		if (idx < 0) return;
		const cap = Math.min(400, this.renderList.length);
		let guard = 0;
		while (this.rendered <= idx && this.rendered < cap && guard++ < 60) {
			const before = this.rendered;
			this.appendNextBatch();
			if (this.rendered === before) break; // 没推进就停，防死循环
		}
		this.cardEls.get(path)?.scrollIntoView({ block: "center" });
	}

	/** 需要跨重渲染保留滚动位置的容器（展开/折叠的重灾区）。 */
	private static readonly SCROLL_SELECTORS = [".vc-cw-nav-sections", ".vc-cw-flow"];

	/** 记下各滚动容器的 scrollTop（只记 >0 的，省得恢复时无谓写 DOM）。 */
	private captureScroll(root: HTMLElement): Record<string, number> {
		const out: Record<string, number> = {};
		for (const sel of CardWorkspaceView.SCROLL_SELECTORS) {
			const el = root.querySelector<HTMLElement>(sel);
			if (el && el.scrollTop > 0) out[sel] = el.scrollTop;
		}
		return out;
	}

	/** 重画后把滚动位置放回（容器可能因折叠而消失，找不到就跳过）。 */
	private restoreScroll(root: HTMLElement, saved: Record<string, number>): void {
		for (const [sel, top] of Object.entries(saved)) {
			const el = root.querySelector<HTMLElement>(sel);
			if (el) el.scrollTop = top;
		}
	}

	/** 单面板模式阈值：窄于此宽度时两块并排会把双方都挤扁，改为**一次只显示一块**。 */
	private static readonly NAV_ONE_PANE_MIN = 520;

	/**
	 * 窄栏下当前显示哪一块：false = 卡片流（默认），true = 导航。
	 * 窄栏不并存两块 —— 用导航头那个切换按钮（panel-left-close）在两者间往返。
	 * 之前是「只隐藏导航、卡片流常驻」，用户一拉窄就变成导航 + 几十像素的卡片列互相挤扁
	 * （2026-10-23 截图反馈）。
	 */
	private narrowNavOpen = false;

	/** 上一次渲染时判定的窄栏状态：resize 回调只在**跨过阈值**时重渲染，避免频繁全量重绘。 */
	private narrowApplied: boolean | null = null;
	/** 容器尺寸观测（跨窄栏阈值时重算布局）。 */
	private sizeObserver: ResizeObserver | null = null;

	/** 容器是否窄到只能单面板（移动端另有覆盖层逻辑，不算在内）。 */
	private isNarrow(): boolean {
		if (Platform.isMobile) return false;
		const w = this.rootEl?.clientWidth ?? 0;
		return w > 0 && w < CardWorkspaceView.NAV_ONE_PANE_MIN;
	}

	/** 导航区是否隐藏（单面板的"卡片流"状态）。 */
	private effectiveNavCollapsed(): boolean {
		if (this.isNarrow()) return !this.narrowNavOpen;
		return this.navCollapsed;
	}

	/** 切换单面板：窄栏是「导航 ↔ 卡片流」互斥；宽栏是「显示/隐藏导航」。 */
	private toggleNavPane(): void {
		if (this.isNarrow()) {
			this.narrowNavOpen = !this.narrowNavOpen;
			this.render();
			return;
		}
		this.navCollapsed = !this.navCollapsed;
		try {
			this.plugin.settings.cwNavCollapsed = this.navCollapsed;
			void this.plugin.saveSettings();
		} catch (e) {
		  /* 非关键状态，失败不影响视图 */
		  swallow('views/card-workspace-view:silent', e)
		}
		this.render();
	}

	/** 移动端：关闭导航覆盖层，回到卡片流。 */
	private closeMobileNav(): void {
		this.mobileDetail = true;
		this.render();
	}

	/** 第 4 期：导航宽度拖拽条（rAF 节流，松手落盘；窄栏 160–480px）。 */
	private attachNavResizer(el: HTMLElement): void {
		let startX = 0;
		let startW = 0;
		let newW = 0;
		let raf = 0;
		const apply = (): void => {
			raf = 0;
			this.rootEl?.style.setProperty("--vc-cw-nav-w", `${newW}px`);
		};
		const down = (ev: MouseEvent): void => {
			ev.preventDefault();
			startX = ev.clientX;
			startW = this.plugin.settings.cwNavWidth || 240;
			const move = (e: MouseEvent): void => {
				newW = Math.max(160, Math.min(480, startW + (e.clientX - startX)));
				if (!raf) raf = requestAnimationFrame(apply);
			};
			const up = (): void => {
				window.removeEventListener("mousemove", move);
				window.removeEventListener("mouseup", up);
				if (raf) cancelAnimationFrame(raf);
				this.plugin.settings.cwNavWidth = newW;
				void this.plugin.saveSettings();
			};
			window.addEventListener("mousemove", move);
			window.addEventListener("mouseup", up);
		};
		el.addEventListener("mousedown", down);
	}

	/** 来源的显示名（工具栏/二级页标题）。 */
	private sourceLabel(src: CardSource): string {
		switch (src.kind) {
			case "all":
				return "全库";
			case "folder":
				return src.value ? src.value : "库根";
			case "tag":
				return src.value ? `#${src.value}` : "全部标签";
			case "property":
				return src.value ?? "属性";
			case "usage":
				return USAGE_LABEL[src.value ?? "any"] ?? "工作轨迹";
			case "reading":
				return src.value ? `在读 · ${src.value}` : "在读";
			case "task":
				return src.value ? `未完成任务 · ${src.value}` : "未完成任务";
			case "recent":
				return src.value
					? `最近 ${USAGE_RECENT_DAYS} 天 · ${src.value}`
					: `最近编辑 · 近 ${USAGE_RECENT_DAYS} 天`;
		}
	}

	/** 顶部全库统计栏容器（建一次，之后只重画内容，避免整树重渲染）。 */
	private navSumEl: HTMLElement | null = null;

	/** 顶部全库统计栏：总字数 · 文件数 · 本月净变动（口径与原生文件浏览器一致）。 */
	private renderNavSummary(nav: HTMLElement): void {
		this.navSumEl = nav.createDiv({ cls: "vc-cw-nav-sum" });
		this.paintNavSummary();
	}

	private paintNavSummary(): void {
		const bar = this.navSumEl;
		if (!bar) return;
		bar.empty();
		const root = this.folderAgg().get("");
		const seg = (label: string, value: string, tip: string, cls?: string) => {
			const s = bar.createSpan({ cls: "vc-cw-nav-sum-seg" });
			s.createSpan({ cls: "vc-cw-nav-sum-k", text: label });
			s.createSpan({ cls: "vc-cw-nav-sum-v" + (cls ? " " + cls : ""), text: value });
			s.setAttribute("aria-label", tip);
		};
		const sep = () => bar.createSpan({ cls: "vc-cw-nav-sum-sep", text: "·" });
		seg("总字数", formatWords(root?.words ?? 0, "short"), "全库 Markdown 总字数");
		sep();
		seg("文件", String(root?.files ?? 0), "全库 Markdown 文件数");
		const n = this.monthNet;
		if (n !== null) {
			sep();
			const text = n === 0 ? "0" : `${n > 0 ? "+" : "-"}${formatWords(Math.abs(n), "short")}`;
			seg("本月", text, "本月至今净增字数（新增 − 删除）", n > 0 ? "is-up" : n < 0 ? "is-down" : undefined);
		}
	}

	/** 取本月至今净增字数（新增−删除）。走 changeSource；60s 内不重复取，取到后只重画统计栏。 */
	private async refreshMonthNet(): Promise<void> {
		if (this.monthNetBusy) return;
		if (this.monthNet !== null && Date.now() - this.monthNetAt < 60_000) return;
		this.monthNetBusy = true;
		try {
			const src = this.plugin.changeSource;
			if (!src) {
				this.monthNet = null;
				return;
			}
			const now = new Date();
			const changes = await src.getFileChanges({ month: monthKey(now) });
			const today = dateKey(now);
			this.monthNet = sumNet(changes.filter((c) => c.timestamp.slice(0, 10) <= today));
			this.monthNetAt = Date.now();
		} catch {
			this.monthNet = null;
		} finally {
			this.monthNetBusy = false;
			// 只重画统计栏，不整树重渲染
			if (this.navSumEl) this.paintNavSummary();
		}
	}

	private renderNav(root: HTMLElement, mobile: boolean): void {
		// 文件夹 → 直属笔记 / 其中已选（每次渲染算一次，节点渲染时只查表）
		this.buildNavFolderMaps();
		const nav = root.createDiv({ cls: "vc-cw-nav" });
		// 移动端导航是覆盖层：is-detail（看卡片流）时整层隐藏，由 CSS 控制，不在这里 addClass

		const head = nav.createDiv({ cls: "vc-cw-nav-head" });
		head.createSpan({ cls: "vc-cw-nav-title", text: "卡片工作台" });
		// 全局展开 / 折叠（参考插件有整套；我们只保留这两个最常用的，放标题行右侧）
		const headAct = head.createSpan({ cls: "vc-cw-nav-headact" });
		const mkHeadBtn = (icon: string, tip: string, run: (ev: MouseEvent) => void): void => {
			const b = headAct.createSpan({ cls: "vc-cw-nav-headbtn" });
			setIcon(b, icon);
			b.setAttribute("aria-label", tip);
			b.title = tip;
			b.addEventListener("click", (ev) => {
				ev.stopPropagation();
				run(ev);
			});
		};
		// 新建入口（2026-11-05）：原来只藏在"文件夹行右键"，用户找不到 → 提到标题行
		mkHeadBtn("file-plus", "新建笔记 / 编号笔记（落在当前文件夹范围）", (ev) =>
			this.openCreateMenu(ev),
		);
		mkHeadBtn("chevrons-up-down", "展开全部分区与文件夹", () => this.expandAll());
		mkHeadBtn("chevrons-down-up", "折叠全部分区与文件夹", () => this.collapseAll());
		// 选中后想确认"选的东西在哪"：一键展开所在区域并滚过去
		mkHeadBtn("target", "定位到已选区域", () => this.revealSelection(true));
		// 移动端：关闭覆盖层回到卡片流（等价于工具栏「← 导航」的往返）；
		// 桌面：单面板模式开关（只显示卡片区）。
		mkHeadBtn(
			"panel-left-close",
			mobile || this.isNarrow() ? "返回卡片流" : "只显示卡片区",
			mobile ? () => this.closeMobileNav() : () => this.toggleNavPane(),
		);

		// 第 4 期：导航筛选框（按名称过滤文件夹/标签树）
		const filterWrap = nav.createDiv({ cls: "vc-cw-nav-filter" });
		const finput = filterWrap.createEl("input", {
			cls: "vc-cw-nav-filter-input",
			type: "text",
			placeholder: "搜索文件 / 筛选文件夹·标签…",
		});
		finput.value = this.navFilterDraft ?? this.navFilter;
		finput.addEventListener("input", () =>
			this.onNavFilter(finput.value, finput.selectionStart ?? finput.value.length),
		);
		// 导航区 = 搜文件（按名称找笔记）；正文搜索归卡片区，两者分工不重叠
		this.renderNavFileHits(nav);

		// 顶部全库统计栏（与原生文件浏览器同一套口径与呈现）
		this.renderNavSummary(nav);

		const sections = nav.createDiv({ cls: "vc-cw-nav-sections" });
		// 分区可开关：关掉的分区整个不渲染（设置 > 卡片工作台 > 显示哪些导航分区）
		const show = (id: string): boolean =>
			!this.plugin.settings.cwHiddenSections.includes(id);
		// 已选（「返回已选」入口；空选时隐藏）
		this.renderSelectedLeaf(sections);
		// 已选文件总览（跨文件夹选中时平铺所有已选笔记）
		if (show("selectedfiles")) this.renderSelectedFilesSection(sections);
		// ① 全库
		this.navLeaf(sections, {
			key: "all",
			label: "全库",
			icon: "vault",
			active: this.source.kind === "all" && !this.onlySelected,
			onClick: () => this.pick({ kind: "all" }),
			scope: { kind: "all" },
		});
		// ② 在读（第 3 期新增：按开始日期年月日分组）
		if (show("reading")) this.renderReadingSection(sections);
		// ②+ 文件（2026-10-23 用户需求）：导航里直接看到并勾选**单篇笔记**
		if (show("files")) this.renderFilesSection(sections);
		// ③ 文件夹
		if (show("folder")) this.navTree(sections, "文件夹", "folder", "folder", this.filterNav(this.folderTree()), "folder", this.selTreeCounts("folder"));
		// ③ 标签
		if (show("tag")) this.navTree(sections, "标签", "tag", "tag", this.filterNav(this.tagTree()), "tag", this.selTreeCounts("tag"));
		// ③b 属性（用户自选的 frontmatter 属性 → 值树；在设置里勾选，不是全部属性）
		if (show("property")) this.renderPropertySection(sections);
		// ③c 三插件联动（星标高亮块 / 收藏大纲 / 阅读路标；只读另外两个插件的数据）
		if (show("plugin-links")) this.renderPluginLinksSection(sections);
		// ④ 工作轨迹（A/B 的落点）
		if (show("usage")) this.renderUsageSection(sections);
		// ④b 有未完成任务 / 最近编辑（第 3 期新增）
		if (show("task")) {
			this.renderGroupedLeafSection(sections, {
				id: "task",
				label: "有未完成任务",
				icon: "list-todo",
				emptyText: "没有未完成的任务",
				kind: "task",
			});
		}
		if (show("recent")) {
			// 2026-11-27：范围口径此前硬编码 7 天且 UI 不显示，用户以为"一堆文件夹却不知范围"。
			// 天数从 matchesSource 同一个常量派生，避免文案与逻辑漂移。
			this.renderGroupedLeafSection(sections, {
				id: "recent",
				label: `最近编辑 · 近 ${USAGE_RECENT_DAYS} 天`,
				icon: "file-edit",
				emptyText: `最近 ${USAGE_RECENT_DAYS} 天没有编辑`,
				kind: "recent",
			});
		}
		// ⑤ 收藏 / ⑥ 卡片盒
		if (show("fav")) this.renderFavoritesSection(sections);
		if (show("box")) this.renderBoxesSection(sections);
		// ⑦ 双链（出链 / 反链，基于当前打开的笔记）
		if (show("links")) this.renderLinksSection(sections);
	}

	/**
	 * 分区头图标（2026-12-03）：setIcon 只插 svg、**不会**给宿主写 data-icon，
	 * 而 styles.css 里 2026-11-27 那套「按图标给分区头上语义色」的规则全靠 `[data-icon="…"]` 选中，
	 * 于是那 20 多条一直是死代码 —— 用户看到的就是"卡片工作台图标还是黑白"。
	 * 统一从这里出图标，属性补上，语义色才真正生效。
	 */
	private navIco(parent: HTMLElement, icon: string): HTMLElement {
		const ico = parent.createSpan({ cls: "vc-cw-nav-ico" });
		setIcon(ico, icon);
		ico.setAttribute("data-icon", icon);
		return ico;
	}

	/** 导航叶子图标的配色类（5 档低饱和，见 styles.css 的 .vc-cwc1–5）。 */
	private tintClassFor(label: string): string {
		let h = 0;
		for (let i = 0; i < label.length; i++) h = (h * 31 + label.charCodeAt(i)) | 0;
		return `vc-cwc${(Math.abs(h) % 5) + 1}`;
	}

	private navLeaf(
		parent: HTMLElement,
		opts: {
			key: string;
			label: string;
			icon: string;
			active: boolean;
			onClick: () => void;
			scope?: CardSource;
		},
	): void {
		const row = parent.createDiv({ cls: "vc-cw-nav-row" + (opts.active ? " is-active" : "") });
		row.createSpan({ cls: "vc-cw-nav-chev is-empty" });
		const ico = row.createSpan({ cls: "vc-cw-nav-ico" });
		setIcon(ico, opts.icon);
		// 2026-12-02 任务②：参考图那种「彩色 + 线性图标」—— 图标仍是 Lucide 线性，
		// 只按标签名取模上色（同一文件夹永远同色，重渲染不会乱跳）。
		// 分区标题不染色：这样"分区标题 / 可点目标"一眼能分，不会整屏彩色噪音。
		ico.addClass(this.tintClassFor(opts.label));
		row.createSpan({ cls: "vc-cw-nav-label", text: opts.label });
		row.addEventListener("click", opts.onClick);
		if (opts.scope) this.attachScopeSelect(row, opts.scope);
	}

	/** 「已选 N 篇」叶子：常渲染但空选时隐藏，便于就地更新（不整表重建）。 */
	private renderSelectedLeaf(parent: HTMLElement): void {
		const row = parent.createDiv({
			cls: "vc-cw-nav-row vc-cw-sel-leaf" + (this.onlySelected ? " is-active" : ""),
		});
		if (this.selected.size === 0) row.addClass("is-hidden");
		row.createSpan({ cls: "vc-cw-nav-chev is-empty" });
		const ico = row.createSpan({ cls: "vc-cw-nav-ico" });
		setIcon(ico, "check-square");
		const label = row.createSpan({ cls: "vc-cw-nav-label" });
		label.appendText("已选 ");
		label.createSpan({ cls: "vc-cw-selcount", text: String(this.selected.size) });
		label.appendText(" 篇");
		row.addEventListener("click", () => this.enterOnlySelected());
	}

	/**
	 * 进入「已选 N 篇」——**范围状态机的统一收口**（2026-10-14 P0 修复）。
	 *
	 * 历史教训：这个入口（导航叶子 + 批量条「返回已选」两处）原先只设 `onlySelected = true`，
	 * 不清 linkMode / pluginLinkKind / activeBoxId → 在联动/双链/卡片盒范围下点「已选」，
	 * `rangeItems()` 仍返回旧范围的数据、而 `scopeLabel()` 已显示「已选笔记」——
	 * 「标题写 A、数据是 B」就是这么来的（两个函数分支优先级还相反，必炸）。
	 * 现在所有入口只调这一个方法，字段清理只此一份。
	 */
	private enterOnlySelected(): void {
		this.onlySelected = true;
		this.linkMode = null;
		this.pluginLinkKind = null;
		this.activeBoxId = null;
		this.refactorFile = null;
		this.focusPath = null;
		this.pendingScrollPath = null;
		this.searchMatched = null;
		this.searchScanToken++;
		if (Platform.isMobile) this.mobileDetail = true;
		this.render();
	}

	/**
	 * 给导航行挂「范围批量选择」：
	 *  - 批量模式下右侧常显一个勾选框（点=整范围选中/取消，不跳转）；
	 *  - 任何模式下右键都有「批量选中此范围 / 取消选择此范围」。
	 */
	/** 让行可键盘操作：div 不设 tabindex 永远进不了 Tab 序列，全键盘用户等于用不了。 */
	private makeKeyRow(row: HTMLElement): void {
		// 已有语义角色（例如文件行的 role="checkbox"）不要被改成 button ——
		// 原实现无条件覆盖，读屏会把"可勾选的块"念成"按钮"（2026-11-05 复审）。
		if (!row.hasAttribute("role")) row.setAttribute("role", "button");
		if (!row.hasAttribute("tabindex")) row.setAttribute("tabindex", "0");
		row.addEventListener("keydown", (ev) => {
			if (ev.key !== "Enter" && ev.key !== " ") return;
			ev.preventDefault();
			ev.stopPropagation();
			row.click(); // 走同一条 click 链路，避免两套行为漂移
		});
	}

	/** 分区头补键盘可达性（树行由 attachScopeSelect 负责，这里只补 is-section）。 */
	private wireNavKeyboard(root: HTMLElement): void {
		root.querySelectorAll<HTMLElement>(".vc-cw-nav-section > .vc-cw-nav-row.is-section").forEach(
			(h) => {
				if (h.getAttribute("tabindex") === "0") return;
				this.makeKeyRow(h);
			},
		);
	}

	private attachScopeSelect(
		row: HTMLElement,
		src: CardSource,
		extraMenu?: (menu: Menu) => void,
	): void {
		this.makeKeyRow(row);
		if (this.batchMode) {
			// is-nest 行是竖排容器（主行 + 统计行 + 子容器），勾选框必须挂进主行，
			// 否则会掉到子容器下面另起一行、还带缩进。
			const host = row.hasClass("is-nest")
				? (row.querySelector(":scope > .vc-cw-nav-main") as HTMLElement | null) ?? row
				: row;
			const box = host.createSpan({ cls: "vc-cw-scope-check" });
			const allSel = this.isScopeAllSelected(src);
			setIcon(box, allSel ? "check-square" : "square");
			row.toggleClass("is-scope-selected", allSel);
			box.addEventListener("click", (ev) => {
				ev.stopPropagation();
				this.toggleScope(src);
			});
		}
		row.addEventListener("contextmenu", (ev) => {
			ev.preventDefault();
			ev.stopPropagation();
			this.lastMenuAt = { x: ev.clientX, y: ev.clientY };
			this.buildScopeMenu(src, extraMenu).showAtMouseEvent(ev);
		});
	}

	/**
	 * 行尾可点的「⋯」：右键菜单在触摸端基本不可达，而属性/标签的值级动作
	 * （改名值、删值、加值）全靠菜单 —— 没有可见入口等于没做（用户 2026-10-23）。
	 */
	private attachRowMore(
		host: HTMLElement,
		src: CardSource,
		extraMenu?: (menu: Menu) => void,
	): void {
		const btn = host.createSpan({ cls: "vc-cw-nav-more" });
		setIcon(btn, "more-horizontal");
		btn.setAttribute("aria-label", "更多操作");
		btn.addEventListener("click", (ev) => {
			ev.stopPropagation();
			const r = btn.getBoundingClientRect();
			this.lastMenuAt = { x: r.left, y: r.bottom };
			this.buildScopeMenu(src, extraMenu).showAtPosition({ x: r.left, y: r.bottom });
		});
	}

	/** 构造导航行的右键菜单（右键与「⋯」共用同一份，避免两套菜单漂移）。 */
	private buildScopeMenu(src: CardSource, extraMenu?: (menu: Menu) => void): Menu {
		{
			const menu = new Menu();
			// 手机上没有右键，长按/⋯ 需要一个显式的「筛到这个范围」入口。
			// （2026-11-05 起父行点按本身也=筛选，这条保留为可发现的显式入口，不再是唯一路径。）
			if (Platform.isMobile) {
				menu.addItem((i) =>
					i
						.setTitle("只看此范围（筛选卡片）")
						.setIcon("filter")
						.onClick(() => this.pick(src)),
				);
				menu.addSeparator();
			}
			menu.addItem((i) =>
				i
					.setTitle("批量选中此范围内的笔记")
					.setIcon("check-square")
					.onClick(() => this.selectScope(src)),
			);
			menu.addItem((i) =>
				i
					.setTitle("取消选择此范围")
					.setIcon("square")
					.onClick(() => this.deselectScope(src)),
			);
			if (src.kind !== "all") {
				const fav = this.isFavorite(src.kind, src.value ?? "");
				menu.addSeparator();
				menu.addItem((i) =>
					i
						.setTitle(fav ? "取消收藏" : "收藏此范围")
						.setIcon("star")
						.onClick(() => {
							void (fav
								? this.removeFavorite(src.kind, src.value ?? "")
								: this.addFavorite(src.kind, src.value ?? ""));
						}),
				);
			}
			// 第 4 期：文件夹专属操作（库根不提供重命名/移动/删除）
			if (src.kind === "folder") {
				const folder = src.value ?? "";
				menu.addSeparator();
				menu.addItem((i) =>
					i.setTitle("在此文件夹新建笔记").setIcon("file-plus").onClick(() => void this.createNoteInFolder(folder)),
				);
				// 编号交给引擎算（虚线：本视图不自己维护序号）
				menu.addItem((i) =>
					i
						.setTitle("在此新建编号笔记…")
						.setIcon("list-ordered")
						.onClick(() => void this.createNumberedNoteInFolder(folder)),
				);
				menu.addItem((i) =>
					i.setTitle("新建子文件夹").setIcon("folder-plus").onClick(() => void this.createSubFolder(folder)),
				);
				if (folder) {
					menu.addItem((i) =>
						i.setTitle("重命名文件夹").setIcon("pencil").onClick(() => void this.renameFolder(folder)),
					);
					menu.addItem((i) =>
						i.setTitle("移动文件夹到…").setIcon("folder-input").onClick(() => void this.moveFolder(folder)),
					);
					menu.addItem((i) =>
						i.setTitle("删除文件夹").setIcon("trash").onClick(() => void this.deleteFolder(folder)),
					);
				}
				menu.addItem((i) =>
					i.setTitle("复制文件夹路径").setIcon("copy").onClick(() => this.copyText(folder || "/")),
				);
				// 「展开到文件」藏在这里：直接放外面太容易误触，一展开就是几十上百行
				menu.addItem((i) =>
					i.setTitle("更多…").setIcon("more-horizontal").onClick(() => this.openFolderMoreMenu(folder)),
				);
				}
			// 第 2 批：标签 / 属性行的专属动作（重命名、删除、批量改值…）由调用方追加
			extraMenu?.(menu);
			return menu;
		}
	}

	// ── 文件夹操作（第 4 期）──

	/**
	 * 导航标题行的「新建」菜单（2026-11-05 交互优化）。
	 * 原先"新建笔记 / 新建编号笔记"只藏在**文件夹行的右键菜单**里，用户根本找不到 → 提到标题行。
	 * 落点：当前范围是文件夹就用它，否则落库根（视图没有"光标位置"可猜，不瞎猜）。
	 * 编号仍完全交给引擎（`NumberedNoteModal` → auto-organize），本视图不造号。
	 */
	private openCreateMenu(ev: MouseEvent): void {
		const folder = this.source.kind === "folder" ? this.source.value ?? "" : "";
		const menu = new Menu();
		menu.addItem((i) =>
			i
				.setTitle(`新建笔记${folder ? `（${folder}）` : "（库根）"}`)
				.setIcon("file-plus")
				.onClick(() => void this.createNoteInFolder(folder)),
		);
		menu.addItem((i) =>
			i
				.setTitle("新建编号笔记…")
				.setIcon("list-ordered")
				.onClick(() => void this.createNumberedNoteInFolder(folder)),
		);
		menu.addItem((i) =>
			i
				.setTitle("新建子文件夹")
				.setIcon("folder-plus")
				.onClick(() => void this.createSubFolder(folder)),
		);
		// 同一 tick 同步弹会被 click 收尾立刻关掉（菜单"闪一下就没"），下一轮再弹
		window.setTimeout(() => menu.showAtMouseEvent(ev), 0);
	}

	/** 给定目录下不重名的路径（文件带扩展名，文件夹 ext 传 ""）。 */
	private uniquePath(folder: string, base: string, ext: string): string {
		// 纯逻辑在 core/card-nav（重名加序号的口径带单测，批量改名也会复用）
		return uniqueVaultPath(
			(p) => !!this.app.vault.getAbstractFileByPath(p),
			folder,
			base,
			ext,
		);
	}

	private async createNoteInFolder(folder: string): Promise<void> {
		const name = window.prompt("新建笔记名称（不含扩展名）", "未命名");
		if (name === null) return;
		const base = name.trim() || "未命名";
		const path = this.uniquePath(folder, base, ".md");
		try {
			const file = await this.app.vault.create(path, "");
			await this.app.workspace.getLeaf(false).openFile(file);
		} catch (e) {
			new Notice("新建笔记失败：" + (e instanceof Error ? e.message : String(e)));
		}
	}

	/**
	 * 「新建编号笔记」：编号完全交给引擎（`core/auto-number` + `auto-organize`）。
	 *
	 * 视图只做四步：标题 → 预览落点 → 确认 → 创建。两个必须兜住的边界：
	 *  - 文件夹不在任何编号根内时引擎返回 null / `ok:false`，**不会凭空造号**，
	 *    这里要把原因原样告诉用户，否则就是"点了没反应"；
	 *  - 创建成功后引擎自己会开标签页（`getLeaf(true)`），视图不再 openFile 抢一次焦点。
	 */
	private async createNumberedNoteInFolder(folder: string): Promise<void> {
		// 交互优化（2026-10-23）：一个模态搞定「标题 + 实时落点 + 同级条目 + 编号根状态」，
		// 不再 prompt → confirm 两连弹（旧流程输完标题才知道不在编号根内）。
		new NumberedNoteModal(this.plugin, folder, () => {
			this.invalidateItems();
			this.render();
		}).open();
	}

	private async createSubFolder(folder: string): Promise<void> {
		const name = window.prompt("子文件夹名称", "新建文件夹");
		if (name === null) return;
		const base = name.trim() || "新建文件夹";
		const path = this.uniquePath(folder, base, "");
		try {
			await this.app.vault.createFolder(path);
			this.schedule();
		} catch (e) {
			new Notice("新建文件夹失败：" + (e instanceof Error ? e.message : String(e)));
		}
	}

	private async renameFolder(folder: string): Promise<void> {
		const old = folder.split("/").pop() ?? folder;
		const name = window.prompt("重命名文件夹", old);
		if (name === null) return;
		const base = name.trim();
		if (!base || base === old) return;
		const parent = folder.includes("/") ? folder.slice(0, folder.lastIndexOf("/")) : "";
		const target = parent ? parent + "/" + base : base;
		try {
			const af = this.app.vault.getAbstractFileByPath(folder);
			if (af) await this.app.vault.rename(af, target);
			this.schedule();
		} catch (e) {
			new Notice("重命名失败：" + (e instanceof Error ? e.message : String(e)));
		}
	}

	private async moveFolder(folder: string): Promise<void> {
		const target = window.prompt("移动到（目标父文件夹路径，留空=库根）", "");
		if (target === null) return;
		const parent = (target.trim() || "").replace(/\/+$/, "");
		if (parent === folder || parent.startsWith(folder + "/")) {
			new Notice("不能移动到自身或其子文件夹");
			return;
		}
		const base = folder.split("/").pop() ?? folder;
		const dest = parent ? parent + "/" + base : base;
		try {
			const af = this.app.vault.getAbstractFileByPath(folder);
			if (af) await this.app.vault.rename(af, dest);
			this.schedule();
		} catch (e) {
			new Notice("移动失败：" + (e instanceof Error ? e.message : String(e)));
		}
	}

	private async deleteFolder(folder: string): Promise<void> {
		if (!window.confirm(`确定删除文件夹「${folder}」及其全部内容？`)) return;
		try {
			const af = this.app.vault.getAbstractFileByPath(folder);
			if (af) await this.app.vault.delete(af, true);
			this.schedule();
		} catch (e) {
			new Notice("删除失败：" + (e instanceof Error ? e.message : String(e)));
		}
	}

	/** 第 4 期：文件夹行拖拽移动（HTML5 drag；自身/子孙落点非法时不高亮、不接收）。 */
	private attachFolderDrag(row: HTMLElement, folder: string): void {
		row.setAttr("draggable", "true");
		row.addEventListener("dragstart", (ev) => {
			ev.stopPropagation();
			this.dragFolder = folder;
			row.addClass("is-dragging");
			ev.dataTransfer?.setData("text/plain", folder);
			if (ev.dataTransfer) ev.dataTransfer.effectAllowed = "move";
		});
		row.addEventListener("dragend", () => {
			this.dragFolder = null;
			row.removeClass("is-dragging");
		});
		row.addEventListener("dragover", (ev) => {
			if (!this.dragFolder || this.dragFolder === folder || folder.startsWith(this.dragFolder + "/")) return;
			ev.preventDefault();
			row.addClass("is-drop-target");
		});
		row.addEventListener("dragleave", () => row.removeClass("is-drop-target"));
		row.addEventListener("drop", (ev) => {
			ev.preventDefault();
			ev.stopPropagation();
			row.removeClass("is-drop-target");
			const src = this.dragFolder;
			this.dragFolder = null;
			if (!src || src === folder || folder.startsWith(src + "/")) return;
			void this.moveFolderTo(src, folder);
		});
	}

	/** 把 src 文件夹移入 target 下（库根 target="" 时移到根）。 */
	private async moveFolderTo(src: string, target: string): Promise<void> {
		const base = src.split("/").pop() ?? src;
		const dest = target ? target + "/" + base : base;
		try {
			const af = this.app.vault.getAbstractFileByPath(src);
			if (af) await this.app.vault.rename(af, dest);
			this.schedule();
		} catch (e) {
			new Notice("移动失败：" + (e instanceof Error ? e.message : String(e)));
		}
	}

	/**
	 * 分区头右侧「跳转到对应视图」入口（悬停可见）。
	 * 只给有独立视图可去的分区渲染 —— 不给点了没反应的按钮。
	 */
	private addSectionJump(head: HTMLElement, sectionId: string): void {
		const cmd = SECTION_JUMP[sectionId];
		if (!cmd) return;
		const btn = head.createSpan({ cls: "vc-cw-nav-jump" });
		setIcon(btn, "arrow-up-right");
		btn.setAttribute("aria-label", "在独立视图中打开");
		btn.addEventListener("click", (ev) => {
			ev.stopPropagation();
			// App.commands 未进 Obsidian 公共类型，与 ui/modal-catalog.ts 同样加断言
			void (this.app as unknown as { commands: { executeCommandById(id: string): Promise<void> } }).commands.executeCommandById(
				CMD_PREFIX + cmd,
			);
		});
	}

	private navTree(
		parent: HTMLElement,
		label: string,
		icon: string,
		secKey: string,
		tree: NavNode[],
		kind: "folder" | "tag",
		selBadge?: Map<string, number>,
	): void {
		const sec = parent.createDiv({ cls: "vc-cw-nav-section" });
		const head = sec.createDiv({ cls: "vc-cw-nav-row is-section" });
		const chev = head.createSpan({ cls: "vc-cw-nav-chev" });
		setIcon(chev, this.collapsed.has(secKey) ? "chevron-right" : "chevron-down");
		const ico = this.navIco(head, icon);
		head.createSpan({ cls: "vc-cw-nav-label", text: label });
		this.addSectionJump(head, secKey);
		head.addEventListener("click", () => {
			this.toggleCollapse(secKey);
		});
		if (this.collapsed.has(secKey)) return;
		const list = sec.createDiv({ cls: "vc-cw-nav-tree" });
		this.renderNavNodes(list, tree, kind, selBadge);
	}

	/**
	 * 「文件」分区：当前范围下的**笔记列表**（2026-10-23 用户需求）。
	 *
	 * 导航原来只能按文件夹 / 标签 / 属性这些"范围"批量选，单篇笔记只能在卡片区勾，
	 * 范围一多就很难受。这里把当前范围的笔记铺进导航：
	 *  - 点行 = 选中 / 取消这一篇（**不跳转**，避免误开笔记打断选择）；
	 *  - 右键 = 选中 / 打开；
	 *  - 顶部搜索词同时过滤文件名与路径；
	 *  - 封顶 200 篇并说明还剩多少，别把导航撑爆（性能约束）。
	 * 选了文件还会触发既有的"自动展开所在文件夹/标签"，双向对得上。
	 */
	private renderFilesSection(parent: HTMLElement): void {
		const sec = parent.createDiv({ cls: "vc-cw-nav-section" });
		const head = sec.createDiv({ cls: "vc-cw-nav-row is-section" });
		const chev = head.createSpan({ cls: "vc-cw-nav-chev" });
		setIcon(chev, this.collapsed.has("files") ? "chevron-right" : "chevron-down");
		this.navIco(head, "file-text");
		head.createSpan({ cls: "vc-cw-nav-label", text: "文件" });
		head.addEventListener("click", () => this.toggleCollapse("files"));
		this.makeKeyRow(head);
		if (this.collapsed.has("files")) return;

		const q = this.navFilter.trim().toLowerCase();
		const items = this.visibleItems().filter(
			(it) => !q || it.title.toLowerCase().includes(q) || it.path.toLowerCase().includes(q),
		);
		const list = sec.createDiv({ cls: "vc-cw-nav-tree" });
		if (items.length === 0) {
			list.createDiv({
				cls: "vc-cw-nav-empty",
				text: q ? `当前范围没有名字含「${this.navFilter.trim()}」的笔记` : "当前范围还没有笔记",
			});
			return;
		}
		// 封顶仍按「可见文件」算：组头数量与真实渲染出来的文件行必须对得上。
		const cap = 200;
		const shown = items.slice(0, cap);
		const hiddenN = items.length - shown.length;
		head.createSpan({ cls: "vc-cw-nav-count", text: hiddenN > 0 ? `${shown.length}+` : String(shown.length) });

		const renderFile = (it: CardItem, container: HTMLElement): void => {
			const on = this.selected.has(it.path);
			const row = container.createDiv({ cls: "vc-cw-nav-row vc-cw-nav-file" });
			row.style.paddingInlineStart = "22px";
			row.dataset.path = it.path;
			row.setAttribute("role", "checkbox");
			row.setAttribute("aria-checked", String(on));
			setIcon(row.createSpan({ cls: "vc-cw-nav-ico" }), "file-text");
			row.createSpan({ cls: "vc-cw-nav-label", text: it.title });
			const apply = (): void => {
				row.toggleClass("is-selected", this.selected.has(it.path));
				row.setAttribute("aria-checked", String(this.selected.has(it.path)));
				this.updateBatchCount();
			};
			row.toggleClass("is-selected", on);
			row.addEventListener("click", (ev) => {
				ev.stopPropagation();
				this.toggleSelect(it.path);
				apply();
				this.scheduleRevealSelection();
			});
			row.addEventListener("contextmenu", (ev) => {
				ev.preventDefault();
				ev.stopPropagation();
				const menu = new Menu();
				menu.addItem((i) =>
					i
						.setTitle(this.selected.has(it.path) ? "取消选中这一篇" : "选中这一篇")
						.setIcon(this.selected.has(it.path) ? "square" : "check-square")
						.onClick(() => {
							this.toggleSelect(it.path);
							apply();
						}),
				);
				menu.addItem((i) =>
					i
						.setTitle("打开笔记")
						.setIcon("file-text")
						.onClick(() => {
							const f = this.app.vault.getAbstractFileByPath(it.path);
							if (f instanceof TFile) void this.app.workspace.getLeaf(false).openFile(f);
						}),
				);
				menu.showAtMouseEvent(ev);
			});
			this.makeKeyRow(row);
		};

		// VC-12：固定三层 年 → 月 → 日。没有创建时间归「未标日期」。
		// 逐文件净变动字数当前没有现成数据，若硬算要新增全库变更扫描，故第二行只显示总字数，不造第三套数字。
		const containers: HTMLElement[] = [list];
		const foldKeyOf = (key: string): string => `files:${key}`;
		const hiddenByParent = (key: string): boolean => {
			const [kind, val = ""] = key.split(":");
			if ((kind === "m" || kind === "d") && this.collapsed.has(foldKeyOf(`y:${val.slice(0, 4)}`))) return true;
			if (kind === "d" && this.collapsed.has(foldKeyOf(`m:${val.slice(0, 7)}`))) return true;
			return false;
		};
		for (const b of fileDateBuckets(shown)) {
			if (hiddenByParent(b.key)) continue;
			const depth = b.key.startsWith("y:") ? 1 : b.key.startsWith("m:") ? 2 : b.key.startsWith("d:") ? 3 : 1;
			while (containers.length > depth) containers.pop();
			const row = (containers[depth - 1] ?? list).createDiv({ cls: "vc-cw-nav-row is-nest" });
			row.dataset.navKey = foldKeyOf(b.key);
			const main = row.createDiv({ cls: "vc-cw-nav-main" });
			const foldKey = foldKeyOf(b.key);
			const isCol = this.collapsed.has(foldKey);
			const foldChev = main.createSpan({ cls: "vc-cw-nav-chev" });
			setIcon(foldChev, isCol ? "chevron-right" : "chevron-down");
			const bold = depth === 1 || depth === 2;
			main.createSpan({ cls: "vc-cw-nav-label" + (bold ? " is-bucket" : ""), text: b.label });
			main.createSpan({ cls: "vc-cw-nav-count", text: String(b.items.length) });
			main.setAttribute("aria-expanded", String(!isCol));
			main.setAttribute("aria-label", `${b.label}，${b.items.length} 篇，点击折叠或展开`);
			const totalWords = b.items.reduce((n, it) => n + (it.words || 0), 0);
			row.createDiv({ cls: "vc-cw-nav-sub", text: `共 ${formatWords(totalWords, "short")} 字` });
			const toggle = (ev: MouseEvent): void => {
				ev.stopPropagation();
				this.toggleCollapse(foldKey);
			};
			foldChev.addEventListener("click", toggle);
			main.addEventListener("click", toggle);
			this.makeKeyRow(main);

			const children = row.createDiv({ cls: "vc-cw-nav-children" });
			containers.push(children);
			const isLeaf = b.key.startsWith("d:") || b.key === "__none__";
			if (isLeaf && !isCol) for (const it of b.items) renderFile(it, children);
		}
		if (hiddenN > 0) {
			list.createDiv({
				cls: "vc-cw-nav-empty",
				text: `还有 ${hiddenN} 篇未显示（换范围或用顶部搜索）`,
			});
		}
	}

	/** 预计算「文件夹 → 直属笔记 / 其中已选」，供文件夹下的文件行渲染（每个节点只查表，不扫库）。 */
	private buildNavFolderMaps(): void {
		const files = new Map<string, CardItem[]>();
		const sel = new Map<string, CardItem[]>();
		for (const it of this.items) {
			const f = it.folder || "";
			let a = files.get(f);
			if (!a) {
				a = [];
				files.set(f, a);
			}
			a.push(it);
			if (this.selected.has(it.path)) {
				let b = sel.get(f);
				if (!b) {
					b = [];
					sel.set(f, b);
				}
				b.push(it);
			}
		}
		this.navFolderFiles = files;
		this.navFolderSelected = sel;
	}

	/** 文件夹右键「更多…」：逐文件夹展开/收起文件；藏深一层，防止误触铺出上百行。 */
	private openFolderMoreMenu(folder: string): void {
		const menu = new Menu();
		const on = this.folderShowFiles.has(folder);
		menu.addItem((i) =>
			i
				.setTitle(on ? "收起此文件夹下的文件" : "展开到文件（只影响这一个文件夹）")
				.setIcon(on ? "folder" : "file-stack")
				.onClick(() => this.toggleFolderFiles(folder)),
		);
		menu.addSeparator();
		menu.addItem((i) =>
			i
				.setTitle(`清空全部文件夹的文件展开（${this.folderShowFiles.size}）`)
				.setIcon("x")
				.setDisabled(this.folderShowFiles.size === 0)
				.onClick(() => {
					this.folderShowFiles.clear();
					this.renderNavOnly();
				}),
		);
		menu.showAtPosition(this.lastMenuAt);
	}

	private toggleFolderFiles(folder: string): void {
		const had = this.folderShowFiles.delete(folder);
		if (!had) {
			this.folderShowFiles.add(folder);
			// 文件夹本身折叠着的话先展开，否则文件出来了也看不见
			const wasCollapsed = this.collapsed.delete(`folder:${folder}`);
			if (wasCollapsed) {
				this.persistCollapsed(); // 内部广播 → 重画导航
				return;
			}
		}
		this.renderNavOnly();
	}

	/** 文件夹下的文件行（「展开到文件」与「已选文件」共用）：点=选中/取消，不跳转。 */
	private renderNavFileRow(host: HTMLElement, it: CardItem): void {
		const on = this.selected.has(it.path);
		const row = host.createDiv({ cls: "vc-cw-nav-row vc-cw-nav-file" });
		row.style.paddingInlineStart = "34px";
		row.dataset.navFile = it.path;
		row.setAttribute("role", "checkbox");
		row.setAttribute("aria-checked", String(on));
		setIcon(row.createSpan({ cls: "vc-cw-nav-ico" }), "file-text");
		row.createSpan({ cls: "vc-cw-nav-label", text: it.title });
		row.toggleClass("is-selected", on);
		const apply = (): void => {
			row.toggleClass("is-selected", this.selected.has(it.path));
			row.setAttribute("aria-checked", String(this.selected.has(it.path)));
			this.updateBatchCount();
		};
		row.addEventListener("click", (ev) => {
			ev.stopPropagation(); // 别让父文件夹行又被 pick 一次
			this.toggleSelect(it.path);
			apply();
		});
		this.makeKeyRow(row);
	}

	/**
	 * 「已选文件」分区（2026-10-23 收尾）：跨文件夹选中后的一份**总览**。
	 *
	 * 文件分散显示在各自文件夹下（见 renderNavNodes），选中一多就很难整体把握；
	 * 这里把所有已选笔记平铺出来，点一行 = 取消选中，右键 = 打开 / 取消。
	 * 没有选中时整个分区不渲染（不占地方）。
	 */
	private renderSelectedFilesSection(parent: HTMLElement): void {
		if (this.selected.size === 0) return;
		const byPath = new Map(this.items.map((it) => [it.path, it]));
		const sec = parent.createDiv({ cls: "vc-cw-nav-section" });
		const head = sec.createDiv({ cls: "vc-cw-nav-row is-section" });
		const chev = head.createSpan({ cls: "vc-cw-nav-chev" });
		setIcon(chev, this.collapsed.has("selectedfiles") ? "chevron-right" : "chevron-down");
		this.navIco(head, "check-square");
		head.createSpan({ cls: "vc-cw-nav-label", text: "已选文件" });
		head.createSpan({ cls: "vc-cw-nav-count", text: String(this.selected.size) });
		head.addEventListener("click", () => this.toggleCollapse("selectedfiles"));
		if (this.collapsed.has("selectedfiles")) return;

		const list = sec.createDiv({ cls: "vc-cw-nav-tree" });
		const paths = [...this.selected];
		for (const path of paths.slice(0, 200)) {
			const it = byPath.get(path);
			const row = list.createDiv({ cls: "vc-cw-nav-row vc-cw-nav-file is-selected" });
			row.style.paddingInlineStart = "22px";
			row.dataset.navFile = path;
			row.setAttribute("role", "checkbox");
			row.setAttribute("aria-checked", "true");
			setIcon(row.createSpan({ cls: "vc-cw-nav-ico" }), "file-text");
			const label = row.createSpan({ cls: "vc-cw-nav-label", text: it?.title ?? path });
			if (it?.folder) label.setAttribute("title", path);
			row.addEventListener("click", (ev) => {
				ev.stopPropagation();
				this.toggleSelect(path); // 点一下取消选中
				this.renderNavOnly(); // 列表会变短，就地重画
			});
			row.addEventListener("contextmenu", (ev) => {
				ev.preventDefault();
				ev.stopPropagation();
				const menu = new Menu();
				menu.addItem((i) =>
					i
						.setTitle("打开笔记")
						.setIcon("file-text")
						.onClick(() => {
							const f = this.app.vault.getAbstractFileByPath(path);
							if (f instanceof TFile) void this.app.workspace.getLeaf(false).openFile(f);
						}),
				);
				menu.addItem((i) =>
					i
						.setTitle("取消选中")
						.setIcon("square")
						.onClick(() => {
							this.toggleSelect(path);
							this.renderNavOnly();
						}),
				);
				menu.showAtMouseEvent(ev);
			});
			this.makeKeyRow(row);
		}
		if (paths.length > 200) {
			list.createDiv({
				cls: "vc-cw-nav-empty",
				text: `还有 ${paths.length - 200} 篇未显示`,
			});
		}
	}

	/** 第 4 期：按导航筛选词保留「自身或子孙命中」的节点（文件夹/标签树通用）。 */
	private filterNav(nodes: NavNode[]): NavNode[] {
		// 纯逻辑在 core/card-nav（含"命中节点保留祖先链"的规则，带单测）
		return filterNavTree(nodes, this.navFilter);
	}

	/**
	 * 「属性」分区：**用户自选**的 frontmatter 属性 → 值 树（设置 › 卡片工作台 › 属性分区里勾选）。
	 * 不是把全部属性堆进导航——那会撑爆它（用户 2026-10-13）。
	 * 点属性名 = 选「带该属性的全部笔记」；点值 = 选「该属性=该值」。
	 * 值按篇数降序、最多列 40 个，避免某些属性（如 id）把导航撑爆。
	 */
	private renderPropertySection(parent: HTMLElement): void {
		const allNames = (this.plugin.settings.cwPropertyTree ?? []).filter((n) => n && n.trim());
		const sec = parent.createDiv({ cls: "vc-cw-nav-section" });
		const head = sec.createDiv({ cls: "vc-cw-nav-row is-section" });
		const chev = head.createSpan({ cls: "vc-cw-nav-chev" });
		setIcon(chev, this.collapsed.has("property") ? "chevron-right" : "chevron-down");
		const ico = this.navIco(head, "table-properties");
		head.createSpan({ cls: "vc-cw-nav-label", text: "属性" });
		head.addEventListener("click", () => this.toggleCollapse("property"));
		if (this.collapsed.has("property")) return;

		// 第 2 批：属性区自己的筛选框。顶部那个筛选框搜的是「文件 / 文件夹 / 标签」，
		// 属性一多就只能靠肉眼扫，用户明确要一个只筛属性名的框。
		const fwrap = sec.createDiv({ cls: "vc-cw-nav-filter" });
		const finput = fwrap.createEl("input", {
			cls: "vc-cw-nav-filter-input vc-cw-prop-filter-input",
			type: "text",
			placeholder: "筛选属性名…",
		});
		finput.value = this.propFilter;
		// ⚠️ 只做**就地显隐**，绝不重渲染：以前每次输入都 setState + renderNavOnly，
		// 导航被整体替换 → 输入框重建 → 光标丢失、打字被打断（用户 2026-10-23 反馈）。
		finput.addEventListener("input", () => this.onPropFilter(finput.value));

		const list = sec.createDiv({ cls: "vc-cw-nav-tree" });
		if (allNames.length === 0) {
			list.createDiv({
				cls: "vc-cw-nav-empty",
				text: "还没有选择属性 —— 点下面的「添加属性」，或去 设置 › 卡片工作台 勾选",
			});
			this.addPropertyRow(list, allNames);
			return;
		}
		// 一次遍历算全部属性的分布（原来每个属性都把 items 扫一遍，属性越多越慢）
		const agg = this.propAgg();
		for (const name of allNames) {
			const a = agg.get(name);
			const valCount = a?.vals ?? new Map<string, number>();
			const filesN = a?.files ?? 0;
			const hasKids = valCount.size > 0;
			const key = `property:${name}`;
			const nodeCollapsed = this.collapsed.has(key);
			const row = list.createDiv({ cls: "vc-cw-nav-row is-nest" });
			// 就地筛选靠它（不重渲染 → 输入框不会被打断）
			row.dataset.propName = name;
			const main = row.createDiv({ cls: "vc-cw-nav-main" });
			const nchev = main.createSpan({ cls: "vc-cw-nav-chev" + (hasKids ? "" : " is-empty") });
			if (hasKids) setIcon(nchev, nodeCollapsed ? "chevron-right" : "chevron-down");
			const nico = main.createSpan({ cls: "vc-cw-nav-ico" });
			setIcon(nico, "table-properties");
			const nlabel = main.createSpan({ cls: "vc-cw-nav-label", text: name });
			nlabel.setAttribute("aria-label", name);
			main.createSpan({ cls: "vc-cw-nav-count", text: String(filesN) });
			const isActiveName = this.source.kind === "property" && (this.source.value ?? "") === name;
			if (isActiveName) row.addClass("is-active");
			row.addEventListener("click", (ev) => {
				// 同文件夹树：值行嵌在本行里，不拦冒泡会把"属性=值"覆盖成"属性"。
				ev.stopPropagation();
				const chevEl = (ev.target as HTMLElement).closest?.(".vc-cw-nav-chev") as HTMLElement | null;
				if (hasKids && chevEl && main.contains(chevEl)) {
					this.toggleCollapse(key);
					return;
				}
				this.pick({ kind: "property", value: name });
			});
			this.attachScopeSelect(row, { kind: "property", value: name }, (menu) =>
				this.appendPropertyMenu(menu, name),
			);
			// 可见入口：值级动作全靠菜单，触摸端右键不可达（2026-10-23）
			this.attachRowMore(main, { kind: "property", value: name }, (menu) =>
				this.appendPropertyMenu(menu, name),
			);
			if (hasKids && !nodeCollapsed) {
				const kids = row.createDiv({ cls: "vc-cw-nav-children" });
				// 值顺序：全数字（评分/等级）按数值升序，其余按篇数降序（见 sortPropValues）
				const ordered = sortPropValues([...valCount.entries()]);
				const sorted = ordered.slice(0, 40);
				for (const [v, n] of sorted) {
					const vr = kids.createDiv({ cls: "vc-cw-nav-row" });
					vr.createSpan({ cls: "vc-cw-nav-chev is-empty" });
					const vico = vr.createSpan({ cls: "vc-cw-nav-ico" });
					setIcon(vico, "dot");
					vr.createSpan({ cls: "vc-cw-nav-label", text: v || "（空值）" });
					vr.createSpan({ cls: "vc-cw-nav-count", text: String(n) });
					const src: CardSource = { kind: "property", value: `${name}=${v}` };
					if (this.source.kind === "property" && (this.source.value ?? "") === src.value) {
						vr.addClass("is-active");
					}
					vr.addEventListener("click", (ev) => {
						ev.stopPropagation(); // 别让父行"属性名"再 pick 一次把值级筛选覆盖掉
						this.pick(src);
					});
					this.attachScopeSelect(vr, src, (menu) => this.appendPropValueMenu(menu, name, v));
					this.attachRowMore(vr, src, (menu) => this.appendPropValueMenu(menu, name, v));
				}
				// 截断要说出来：静默只显示 40 个会被当成"数据丢了"
				if (ordered.length > sorted.length) {
					kids.createDiv({
						cls: "vc-cw-nav-empty",
						text: `还有 ${ordered.length - sorted.length} 个值未显示`,
					});
				}
			}
		}
		// 挂在最后：添加属性的入口就在列表里，不必去设置页
		this.addPropertyRow(list, allNames);
		list.createDiv({ cls: "vc-cw-nav-empty vc-cw-prop-nomatch is-hidden" });
		// 重绘后沿用当前筛选（就地显隐，不重建输入框）
		this.applyPropFilterInPlace(list);
	}

	// ── 第 2 批：属性 / 标签的就地编辑（不跳设置页、不切视图）──

	private propFilter = "";
	private propFilterDraft: string | null = null;
	private propFilterTimer: number | null = null;

	/**
	 * 属性名筛选：**就地显隐**，不触发展开/收起之外的任何重绘。
	 * （旧实现 200ms 后 renderNavOnly，导航被整体替换，打字必被打断。）
	 */
	private onPropFilter(value: string): void {
		this.propFilter = value;
		this.propFilterDraft = null;
		this.applyPropFilterInPlace();
	}

	/** 按 `propFilter` 显示/隐藏属性行，并维护"没有匹配"提示。 */
	private applyPropFilterInPlace(scope?: HTMLElement): void {
		const root = scope ?? this.rootEl;
		if (!root) return;
		const q = this.propFilter.trim().toLowerCase();
		let shown = 0;
		root.querySelectorAll<HTMLElement>(".vc-cw-nav-row[data-prop-name]").forEach((row) => {
			const hit = !q || (row.dataset.propName ?? "").toLowerCase().includes(q);
			row.toggleClass("is-filtered-out", !hit);
			if (hit) shown++;
		});
		const hint = root.querySelector<HTMLElement>(".vc-cw-prop-nomatch");
		if (hint) {
			hint.toggleClass("is-hidden", !q || shown > 0);
			hint.setText(q ? `没有名字含「${this.propFilter.trim()}」的属性` : "");
		}
	}

	/** 属性列表末尾的「+ 添加属性」：只列库里真实存在、且还没进分区的属性名。 */
	private addPropertyRow(list: HTMLElement, names: string[]): void {
		const row = list.createDiv({ cls: "vc-cw-nav-row vc-cw-nav-add-row" });
		setIcon(row.createSpan({ cls: "vc-cw-nav-ico" }), "plus");
		row.createSpan({ cls: "vc-cw-nav-label", text: "添加属性" });
		row.title = "从库里的属性中挑一个加入这个分区";
		row.addEventListener("click", (ev) => {
			ev.stopPropagation();
			const counts = new Map<string, number>();
			for (const it of this.items) {
				for (const k of Object.keys(it.props)) {
					if (!it.props[k] || it.props[k].length === 0) continue;
					counts.set(k, (counts.get(k) ?? 0) + 1);
				}
			}
			const unused = [...counts.entries()]
				.filter(([n]) => !names.includes(n))
				.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh"))
				.slice(0, 30);
			const menu = new Menu();
			if (unused.length === 0) {
				menu.addItem((i) => i.setTitle("库里没有更多可添加的属性").setDisabled(true));
			}
			for (const [n, c] of unused) {
				menu.addItem((i) =>
					i
						.setTitle(`${n}（${c} 篇）`)
						.setIcon("table-properties")
						.onClick(() => void this.addPropertyToSection(n)),
				);
			}
			menu.showAtMouseEvent(ev);
		});
	}

	private async addPropertyToSection(name: string): Promise<void> {
		const list = [...(this.plugin.settings.cwPropertyTree ?? [])];
		if (list.includes(name)) return;
		list.push(name);
		this.plugin.settings.cwPropertyTree = list;
		await this.plugin.saveSettings();
		// 分区折叠着的话先展开，否则"加了但看不见"；persist 会广播重画，没折叠时自己重画一次
		if (this.collapsed.delete("property")) this.persistCollapsed();
		else this.renderNavOnly();
	}

	/** 属性名行的专属右键项：批量改值 / 加值、重命名键、删除键、从分区移除。 */
	private appendPropertyMenu(menu: Menu, name: string): void {
		const files = this.propFiles(name);
		menu.addSeparator();
		menu.addItem((i) =>
			i
				.setTitle(`批量改值…（带此属性的 ${files.length} 篇）`)
				.setIcon("pencil-line")
				.setDisabled(files.length === 0)
				.onClick(() => openBulkPropsFor(this.plugin, files, "set", name, "property")),
		);
		menu.addItem((i) =>
			i
				.setTitle("添加值…（并入已有值）")
				.setIcon("plus")
				.setDisabled(files.length === 0)
				.onClick(() => void this.addPropValuePrompt(name, files)),
		);
		menu.addItem((i) =>
			i
				.setTitle("重命名属性键…（全库该属性）")
				.setIcon("pencil")
				.setDisabled(files.length === 0)
				.onClick(() => void this.renamePropPrompt(name, files)),
		);
		menu.addItem((i) =>
			i
				.setTitle(`删除属性（${files.length} 篇）`)
				.setIcon("trash")
				.setDisabled(files.length === 0)
				.onClick(() => this.runPropDelete(name, files)),
		);
		menu.addSeparator();
		menu.addItem((i) =>
			i
				.setTitle("从「属性」分区移除")
				.setIcon("eye-off")
				.onClick(() => void this.removePropertyFromSection(name)),
		);
	}

	/** 属性值行的菜单项：改值 / 删值 / 把选中 N 篇设为此值。 */
	private appendPropValueMenu(menu: Menu, name: string, v: string): void {
		const sel = this.selectedFiles();
		const hits = itemPathsForPropValue(this.items, name, v).length;
		menu.addSeparator();
		menu.addItem((i) =>
			i
				.setTitle(`修改这个值…（全库 ${hits} 篇）`)
				.setIcon("pencil")
				.setDisabled(hits === 0)
				.onClick(() => void this.renamePropValuePrompt(name, v, hits)),
		);
		menu.addItem((i) =>
			i
				.setTitle(`删除这个值（${hits} 篇）`)
				.setIcon("trash")
				.setDisabled(hits === 0)
				.onClick(() => this.deletePropValue(name, v)),
		);
		menu.addSeparator();
		menu.addItem((i) =>
			i
				.setTitle(`把选中的 ${sel.length} 篇设为 ${name} = ${v || "（空）"}`)
				.setIcon("check")
				.setDisabled(sel.length === 0)
				.onClick(() =>
					runBulkAction(this.plugin, {
						title: `批量设值：${name} = ${v}`,
						detail: `将把选中的 ${sel.length} 篇笔记的「${name}」设为「${v}」（已有值会被覆盖）。`,
						req: {
							files: sel,
							kind: "property",
							mode: "set",
							propName: name,
							propValue: v,
							forceText: true,
						},
						onDone: () => this.afterBulkChange(),
					}),
				),
		);
	}

	/** 标签行的专属右键项：重命名（含子标签）/ 删除（精确 / 含子标签）/ 仅清正文内联。 */
	private appendTagMenu(menu: Menu, tag: string): void {
		const all = this.tagFiles(tag, true);
		const exact = this.tagFiles(tag, false);
		menu.addSeparator();
		menu.addItem((i) =>
			i
				.setTitle(`重命名标签 #${tag}…（含子标签）`)
				.setIcon("pencil")
				.setDisabled(all.length === 0)
				.onClick(() => void this.renameTagPrompt(tag, all)),
		);
		menu.addItem((i) =>
			i
				.setTitle(`删除标签 #${tag}（${exact.length} 篇，仅精确）`)
				.setIcon("trash")
				.setDisabled(exact.length === 0)
				.onClick(() => this.runTagDelete(tag, exact, false)),
		);
		menu.addItem((i) =>
			i
				.setTitle(`删除标签及子标签（${all.length} 篇）`)
				.setIcon("trash-2")
				.setDisabled(all.length === 0)
				.onClick(() => this.runTagDelete(tag, all, true)),
		);
		menu.addItem((i) =>
			i
				.setTitle("仅清正文内联 #标签（保留 frontmatter）")
				.setIcon("eraser")
				.setDisabled(all.length === 0)
				.onClick(() => this.runTagInlineStrip(tag, all)),
		);
	}

	/** 某标签（可选含子标签）下的笔记文件。索引取路径，匹配规则见 core/card-source。 */
	private tagFiles(tag: string, includeSubs: boolean): TFile[] {
		return itemPathsForTag(this.items, tag, includeSubs)
			.map((p) => this.app.vault.getAbstractFileByPath(p))
			.filter((f): f is TFile => f instanceof TFile);
	}

	/** 属性聚合缓存：属性名 → { 篇数, 值分布 }（items 换新才重算）。 */
	private propAgg(): Map<string, { files: number; vals: Map<string, number> }> {
		if (this.propAggCache?.items === this.items) return this.propAggCache.map;
		const map = new Map<string, { files: number; vals: Map<string, number> }>();
		for (const it of this.items) {
			for (const [k, vs] of Object.entries(it.props)) {
				if (!vs || vs.length === 0) continue;
				let a = map.get(k);
				if (!a) {
					a = { files: 0, vals: new Map<string, number>() };
					map.set(k, a);
				}
				a.files++;
				for (const v of vs) a.vals.set(v, (a.vals.get(v) ?? 0) + 1);
			}
		}
		this.propAggCache = { items: this.items, map };
		return map;
	}

	/** 带某属性的笔记文件。 */
	private propFiles(name: string): TFile[] {
		const paths = new Set(itemPathsForProp(this.items, name));
		return [...paths]
			.map((p) => this.app.vault.getAbstractFileByPath(p))
			.filter((f): f is TFile => f instanceof TFile);
	}

	/** 带「某属性 = 某值」的笔记文件。 */
	private propValueFiles(name: string, value: string): TFile[] {
		const paths = new Set(itemPathsForPropValue(this.items, name, value));
		return [...paths]
			.map((p) => this.app.vault.getAbstractFileByPath(p))
			.filter((f): f is TFile => f instanceof TFile);
	}

	/** 批量写盘后：索引标脏 + 重渲染（items 里的标签/属性已过期）。 */
	private afterBulkChange(): void {
		this.invalidateItems();
		this.render();
	}

	private async renameTagPrompt(tag: string, files: TFile[]): Promise<void> {
		const nn = await promptText(this.plugin, {
			title: `重命名标签 #${tag}`,
			label: `把 ${files.length} 篇笔记里的 #${tag}（含子标签）重命名为：`,
			placeholder: "新标签名（可用 / 分层）",
			initial: tag,
			validate: (v) =>
				v === tag ? "与新名相同" : /[\s#]/.test(v) ? "标签名不能含空格或 #" : null,
		});
		if (!nn || nn === tag) return;
		runBulkAction(this.plugin, {
			title: `重命名 #${tag} → #${nn}`,
			detail: `将把 ${files.length} 篇笔记里的 #${tag}（含子标签）重命名为 #${nn}（frontmatter + 正文内联）。`,
			req: {
				files,
				kind: "tag",
				mode: "rename",
				tag,
				tagNewName: nn,
				includeDescendants: true,
			},
			onDone: () => this.afterBulkChange(),
		});
	}

	private runTagDelete(tag: string, files: TFile[], desc: boolean): void {
		runBulkAction(this.plugin, {
			title: `删除标签 #${tag}`,
			detail: `将从 ${files.length} 篇笔记里删除标签 #${tag}${desc ? "（含子标签）" : "（仅精确）"}：frontmatter 与正文内联一起清理。`,
			req: { files, kind: "tag", mode: "delete", tag, includeDescendants: desc },
			onDone: () => this.afterBulkChange(),
		});
	}

	private runTagInlineStrip(tag: string, files: TFile[]): void {
		runBulkAction(this.plugin, {
			title: `清除正文内联 #${tag}`,
			detail: `将从 ${files.length} 篇笔记的正文里移除内联 #${tag}（含子标签）；frontmatter 的 tags 保留不动。`,
			req: {
				files,
				kind: "tag",
				mode: "delete",
				tag,
				includeDescendants: true,
				inlineOnly: true,
			},
			onDone: () => this.afterBulkChange(),
		});
	}

	private async renamePropPrompt(name: string, files: TFile[]): Promise<void> {
		const nn = await promptText(this.plugin, {
			title: `重命名属性「${name}」`,
			label: `把 ${files.length} 篇笔记里的属性 ${name} 改名为：`,
			placeholder: "新属性名",
			initial: name,
			validate: (v) =>
				v === name ? "与新名相同" : /[\s#:]/.test(v) ? "属性名不能含空格 / # / :" : null,
		});
		if (!nn || nn === name) return;
		runBulkAction(this.plugin, {
			title: `${name} → ${nn}`,
			detail: `将修改 ${files.length} 篇笔记：只改属性键，值保持不变（单事务，可撤销）。`,
			req: { files, kind: "property", mode: "rename", propName: name, propNewName: nn },
			onDone: () => {
				// 分区显示列表跟着改名，否则重命名完好端端少一行
				const list = this.plugin.settings.cwPropertyTree ?? [];
				this.plugin.settings.cwPropertyTree = list.map((n) => (n === name ? nn : n));
				void this.plugin.saveSettings();
				this.afterBulkChange();
			},
		});
	}

	/** 给「带此属性」的笔记批量并入一个新值（例如给所有评分笔记补 4）。 */
	private async addPropValuePrompt(name: string, files: TFile[]): Promise<void> {
		const v = await promptText(this.plugin, {
			title: `给「${name}」添加值`,
			label: `给带此属性的 ${files.length} 篇笔记并入一个新值：`,
			placeholder: "新值，例如 4",
			validate: (s) => (s.trim() === "" ? "值不能为空" : null),
		});
		if (v === null) return;
		runBulkAction(this.plugin, {
			title: `添加值 ${name} += ${v}`,
			detail: `将给 ${files.length} 篇笔记的「${name}」并入「${v}」：原本没有值就新建，已有同值会跳过。`,
			req: {
				files,
				kind: "property",
				mode: "add",
				propName: name,
				propValue: v,
				existing: "append",
				forceText: true,
			},
			onDone: () => this.afterBulkChange(),
		});
	}

	/** 改「某属性 = 某值」里的那个值：只替换匹配项，列表属性的其它元素不动。 */
	private async renamePropValuePrompt(name: string, oldV: string, hits: number): Promise<void> {
		const nv = await promptText(this.plugin, {
			title: `修改「${name}」的值`,
			label: `把 ${hits} 篇笔记里 ${name} = ${oldV || "（空值）"} 改成：`,
			placeholder: "新值",
			initial: oldV,
			validate: (s) => (s === oldV ? "与新值相同" : null),
		});
		if (nv === null || nv === oldV) return;
		runBulkAction(this.plugin, {
			title: `改值 ${name}: ${oldV} → ${nv}`,
			detail: `将修改 ${hits} 篇笔记里「${name}」等于「${oldV}」的那一个值；列表属性的其他值保持不动。`,
			req: {
				files: this.propValueFiles(name, oldV),
				kind: "property",
				mode: "rename-value",
				propName: name,
				propMatchValue: oldV,
				propValue: nv,
				forceText: true,
			},
			onDone: () => this.afterBulkChange(),
		});
	}

	/** 删「某属性 = 某值」：标量 → 整个键消失；列表 → 只移除该元素（删空后删键）。 */
	private deletePropValue(name: string, value: string): void {
		const files = this.propValueFiles(name, value);
		runBulkAction(this.plugin, {
			title: `删除值 ${name} = ${value || "（空值）"}`,
			detail: `将从 ${files.length} 篇笔记里移除「${name}」的这个值：标量属性会整个键消失，列表属性只移除该元素。`,
			req: {
				files,
				kind: "property",
				mode: "delete",
				propName: name,
				propMatchValue: value,
				listOp: "remove-element",
				deleteIfEmpty: true,
			},
			onDone: () => this.afterBulkChange(),
		});
	}

	private runPropDelete(name: string, files: TFile[]): void {
		runBulkAction(this.plugin, {
			title: `删除属性「${name}」`,
			detail: `将从 ${files.length} 篇笔记里删除属性 ${name}（键和值一起删）。`,
			req: { files, kind: "property", mode: "delete", propName: name },
			onDone: () => this.afterBulkChange(),
		});
	}

	private async removePropertyFromSection(name: string): Promise<void> {
		this.plugin.settings.cwPropertyTree = (this.plugin.settings.cwPropertyTree ?? []).filter(
			(n) => n !== name,
		);
		await this.plugin.saveSettings();
		this.renderNavOnly();
	}

	/**
	 * 导航区「搜文件」：按**文件名 / 路径**匹配（不搜正文 —— 正文归卡片区搜索）。
	 * 排序：完全同名 > 文件名前缀 > 文件名包含 > 仅路径包含。
	 */
	private searchFiles(q: string, limit: number): CardItem[] {
		const lower = q.toLowerCase();
		const hits: Array<{ it: CardItem; score: number }> = [];
		for (const it of this.items) {
			const t = it.title.toLowerCase();
			let score = -1;
			if (t === lower) score = 0;
			else if (t.startsWith(lower)) score = 1;
			else if (t.includes(lower)) score = 2;
			else if (it.path.toLowerCase().includes(lower)) score = 3;
			if (score >= 0) hits.push({ it, score });
		}
		hits.sort((a, b) => a.score - b.score || a.it.title.localeCompare(b.it.title));
		return hits.slice(0, limit).map((h) => h.it);
	}

	/**
	 * 导航区顶部「匹配的笔记」结果区（只在筛选词非空时出现）。
	 * 点一条 = 切到它所在文件夹 + 高亮该笔记（范围不塌缩成一篇，卡片区仍可继续搜内容）。
	 */
	private renderNavFileHits(nav: HTMLElement): void {
		const q = this.navFilter.trim();
		if (!q) return;
		const LIMIT = 20;
		const hits = this.searchFiles(q, LIMIT);
		const box = nav.createDiv({ cls: "vc-cw-nav-hits" });
		const head = box.createDiv({ cls: "vc-cw-nav-hits-head" });
		head.setText(hits.length > 0 ? `匹配的笔记 ${hits.length >= LIMIT ? `${LIMIT}+` : hits.length}` : "没有匹配的笔记");
		for (const it of hits) {
			const row = box.createDiv({ cls: "vc-cw-nav-hit" });
			setIcon(row.createSpan({ cls: "vc-cw-nav-hit-ico" }), "file-text");
			row.createSpan({ cls: "vc-cw-nav-hit-title", text: it.title });
			row.createSpan({ cls: "vc-cw-nav-hit-path", text: it.folder || "/" });
			row.title = `定位并高亮此笔记（不在当前范围时才会切到「${it.folder || "库根"}」）`;
			row.addEventListener("click", () => this.pickNoteFolder(it));
		}
	}

	/** 点搜到的笔记：优先只定位高亮；不在当前范围时才切到它所在文件夹。 */
	private pickNoteFolder(it: CardItem): void {
		// 2026-11-05 修误导：原先无条件把范围切到该笔记所在文件夹 ——
		// 用户只是"找它在哪"，却把正在看的范围换掉了（卡片区一刷新就"东西没了"）。
		// 现在在当前范围里能定位到就只高亮 + 滚动，范围不动。
		const inScope = this.visibleItems().some((x) => x.path === it.path);
		if (inScope) {
			this.focusPath = it.path;
			this.pendingScrollPath = it.path;
			this.render();
			return;
		}
		// 一次 render 完成（2026-10-14 P1）：pick() 自己会 render 且把 focusPath 清掉，
		// 旧写法是先 pick（渲一次、focus 被清）再设 focus 又渲一次 → 画面闪一下。
		// 现在把 focus 作为参数交给 pick，在它 render 之前设好。
		this.pick(
			{ kind: "folder", value: it.folder, includeSubs: true },
			{ focusPath: it.path, scrollTo: it.path },
		);
	}

	/** 导航筛选输入（200ms 防抖）。 */
	private navFilterTimer: number | null = null;
	private onNavFilter(value: string, caret: number): void {
		if (this.navFilterTimer !== null) window.clearTimeout(this.navFilterTimer);
		const v = value;
		this.navFilterDraft = v; // 同上：防中途重绘回滚输入
		this.navFilterTimer = window.setTimeout(() => {
			this.navFilterTimer = null;
			this.navFilter = v;
			this.navFilterDraft = null;
			this.renderNavOnly(); // 只筛导航树，卡片区不受影响
			this.refocusInput(".vc-cw-nav-filter-input", caret);
		}, 200);
	}

	private renderNavNodes(
		parent: HTMLElement,
		nodes: NavNode[],
		kind: "folder" | "tag",
		selBadge?: Map<string, number>,
	): void {
		const agg = kind === "folder" ? this.folderAgg() : null;
		for (const n of nodes) {
			const isFolder = kind === "folder";
			const key = `${kind}:${n.value}`;
			const hasKids = n.children.length > 0;
			const collapsed = this.collapsed.has(key);
			// 节点行一律是「竖排容器」：主行 + 统计行 + 子节点容器。
			// 缩进由容器嵌套产生、并自带层级引导线，不再用 inline padding 手算
			// （手算只能缩进、画不出线）。
			const row = parent.createDiv({ cls: "vc-cw-nav-row is-nest" });
			// 供「定位到已选区域」滚动定位（key 与折叠键同构：`folder:x` / `tag:x`）
			row.dataset.navKey = key;
			if (isFolder && n.value) this.attachFolderDrag(row, n.value);
			const main = row.createDiv({ cls: "vc-cw-nav-main" });
			const chev = main.createSpan({ cls: "vc-cw-nav-chev" + (hasKids ? "" : " is-empty") });
			if (hasKids) {
				setIcon(chev, collapsed ? "chevron-right" : "chevron-down");
				// 箭头是**唯一**的折叠入口（行点击=筛选），必须自解释
				chev.title = collapsed ? "展开子项" : "收起子项";
			}
			// 图标：文件夹 folder/folder-open，标签 tag（此前只有文件夹有图标，标签缺）
			const ico = main.createSpan({ cls: "vc-cw-nav-ico" });
			setIcon(ico, isFolder ? (collapsed ? "folder" : "folder-open") : "tag");
			const label = main.createSpan({ cls: "vc-cw-nav-label", text: n.label });
			// 截断模式下给全名 tooltip：名字再长也能悬停看全
			label.setAttribute("aria-label", n.label);
			if (isFolder) {
				const a = agg?.get(n.value);
				// 右侧与原生文件浏览器同口径：已读 / 总文件数
				main.createSpan({ cls: "vc-cw-nav-count", text: a ? `${a.read}/${a.files}` : "0/0" });
				// 第二行：未完成 N · 子夹 N · 字数（为 0 的不显示；简略文案与文件浏览器增强同口径）。
				// 不再显示「更新于」——文件夹的更新时间对导航没有决策价值（用户 2026-10-13）。
				// 行本身允许换行（见 styles.css .vc-cw-nav-sub），窄栏也不截断。
				const pieces: string[] = [];
				if (a) {
					if (a.incomplete > 0) pieces.push(`未完成${a.incomplete}`);
					if (a.subfolders > 0) pieces.push(`子夹${a.subfolders}`);
					if (a.words > 0) pieces.push(`字数 ${formatWords(a.words, "short")}`);
				}
				if (pieces.length > 0) {
					row.createDiv({ cls: "vc-cw-nav-sub", text: pieces.join(" · ") });
				}
			} else {
				// 标签：子树口径（父标签 = 自身 + 子孙）。原来显示直接命中，父节点常是 0，
				// 用户会读成"这里没有笔记"（2026-10-23 收尾）。
				main.createSpan({ cls: "vc-cw-nav-count", text: String(this.tagCounts().get(n.value) ?? 0) });
			}
			const isActive =
				this.source.kind === kind && (this.source.value ?? "") === n.value;
			if (isActive) row.addClass("is-active");
			// 已选来源徽标：这个节点上勾过几篇（批量模式下常驻，不依赖 hover）
			const selN = selBadge?.get(n.value) ?? 0;
			if (selN > 0) {
				const b = main.createSpan({ cls: "vc-cw-nav-selbadge" });
				b.setText(`✓${selN}`);
				b.setAttribute("title", `已选 ${selN} 篇来自这里`);
			}
			row.addEventListener("click", (ev) => {
				// ⚠️ 必须先 stopPropagation：子节点容器就长在本 row 里面，不拦的话点最深一层
				// 会沿祖先链把**每一层父夹都 pick 一遍**，最后外层覆盖内层 —— 这才是
				// 「子夹选不中 / 折不了」的真凶（2026-10-23 复审，不是箭头太小的问题）。
				ev.stopPropagation();
				// 用 closest 而不是 hasClass：setIcon 渲染的是 svg/path，点到图形本体时
				// target 是 svg 而非 span，hasClass 恒 false → 点小三角被当成"选中"。
				const chevEl = (ev.target as HTMLElement).closest?.(".vc-cw-nav-chev") as HTMLElement | null;
				const onChev = !!chevEl && main.contains(chevEl);
				if (hasKids && onChev) {
					this.toggleCollapse(key); // 点小三角 = 纯折叠/展开
					return;
				}
				// 2026-11-05 语义收敛（用户反馈"再点一次怎么变折叠了"）：
				//   · 小三角 = **只**折叠/展开（唯一入口，目标够大、有 hover 反馈）
				//   · 行其它位置 = **只**筛选到这个范围（幂等：再点一次还是这个范围，不会突然收起）
				// 桌面与移动统一。原先移动端父行只展开不筛选，导致"点了文件夹卡片区却没变"。
				// 折叠态下点行会先展开再筛选：只改集合、不单独 render（pick 内部会重画一次）。
				if (hasKids && collapsed) {
					this.collapsed.delete(key);
					this.persistCollapsed();
				}
				this.pick({ kind, value: n.value, includeSubs: true });
			});
			this.attachScopeSelect(
				row,
				{ kind, value: n.value, includeSubs: true },
				// 标签行：右键可直接重命名 / 删除（不用切到标签树视图）
				kind === "tag" ? (menu) => this.appendTagMenu(menu, n.value) : undefined,
			);
			if (kind === "tag") {
				this.attachRowMore(main, { kind, value: n.value, includeSubs: true }, (menu) =>
					this.appendTagMenu(menu, n.value),
				);
			}
			if (hasKids && !collapsed) {
				const kids = row.createDiv({ cls: "vc-cw-nav-children" });
				this.renderNavNodes(kids, n.children, kind, selBadge);
			}
			// 文件夹下的文件行：
			//  ①「展开到文件」（逐文件夹，全局展开/折叠不碰它）；
			//  ② **有已选时**自动把该文件夹里被选中的文件铺出来 —— 选完立刻看得见、能继续勾。
			if (kind === "folder") {
				const wantAll = this.folderShowFiles.has(n.value);
				const list = wantAll
					? this.navFolderFiles.get(n.value) ?? []
					: this.navFolderSelected.get(n.value) ?? [];
				if (list.length > 0) {
					const wrap = row.createDiv({ cls: "vc-cw-nav-children vc-cw-nav-files" });
					for (const it of list.slice(0, 200)) this.renderNavFileRow(wrap, it);
					if (list.length > 200) {
						wrap.createDiv({
							cls: "vc-cw-nav-empty",
							text: `还有 ${list.length - 200} 篇未显示`,
						});
					}
				}
			}
		}
	}

	/**
	 * 文件夹聚合（单次遍历，O(文件数 × 层深)）。
	 *
	 * 为什么不用 `explorer-stats.aggregateFolders`：那套要先 `buildFileRecords` 再聚合，
	 * 等于把全库再扫一遍；这里所有数据都已在 `this.items` 里，直接就地汇总，
	 * 既省一趟 IO，也天然和卡片流口径一致（同一批 items）。
	 * 绝不改成「每行各自遍历文件」——那是 O(行数 × 文件数)，大库必卡。
	 */
	private folderAgg(): Map<string, FolderAgg> {
		if (this.folderAggCache) return this.folderAggCache;
		const m = new Map<string, FolderAgg>();
		const get = (p: string): FolderAgg => {
			let a = m.get(p);
			if (!a) {
				a = { files: 0, read: 0, words: 0, incomplete: 0, date: 0, subfolders: 0 };
				m.set(p, a);
			}
			return a;
		};
		// 直接子文件夹计数（与 explorer-stats.aggregateFolders 的 subfolders 同口径：
		// 只数直接子夹，不含子孙）。来自库内全部文件夹，与 items 无关——
		// 空文件夹（没有 .md）也该在导航里显示「子夹 N」。
		const allFolders =
			typeof this.app.vault.getAllFolders === "function" ? this.app.vault.getAllFolders() : [];
		for (const f of allFolders) {
			const p = normFolderPath(f.path);
			if (!p) continue;
			const parent = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
			get(parent).subfolders++;
		}
		for (const it of this.items) {
			// 库根合计：每篇都要同时计入 "" —— 只 get("") 建空对象而不累加，
			// 会让顶部统计栏永远是「总字数 0 · 文件 0」（2026-10-12 实测踩到）。
			const rootAgg = get("");
			rootAgg.files++;
			if (it.read) rootAgg.read++;
			rootAgg.words += it.words;
			if (it.incompletePct >= 0) rootAgg.incomplete++;
			if (it.mtime > rootAgg.date) rootAgg.date = it.mtime;
			const parts = it.folder ? it.folder.split("/") : [];
			for (let i = 0; i < parts.length; i++) {
				const a = get(parts.slice(0, i + 1).join("/"));
				a.files++;
				if (it.read) a.read++;
				a.words += it.words;
				if (it.incompletePct >= 0) a.incomplete++;
				if (it.mtime > a.date) a.date = it.mtime;
			}
		}
		this.folderAggCache = m;
		return m;
	}

	private renderUsageSection(parent: HTMLElement): void {
		const sec = parent.createDiv({ cls: "vc-cw-nav-section" });
		const head = sec.createDiv({ cls: "vc-cw-nav-row is-section" });
		const chev = head.createSpan({ cls: "vc-cw-nav-chev" });
		setIcon(chev, this.collapsed.has("usage") ? "chevron-right" : "chevron-down");
		const ico = this.navIco(head, "activity");
		head.createSpan({ cls: "vc-cw-nav-label", text: "工作轨迹" });
		this.addSectionJump(head, "usage");
		head.addEventListener("click", () => this.toggleCollapse("usage"));
		if (this.collapsed.has("usage")) return;
		const list = sec.createDiv({ cls: "vc-cw-nav-tree" });
		// 一次遍历算完 6 类轨迹的篇数（原来每行都 filterBySource 扫一遍全库）
		const counts = new Map<string, number>();
		for (const it of this.items) {
			for (const u of USAGE_ITEMS) {
				if (matchesSource(it, { kind: "usage", value: u.value })) {
					counts.set(u.value, (counts.get(u.value) ?? 0) + 1);
				}
			}
		}
		for (const u of USAGE_ITEMS) {
			const row = list.createDiv({ cls: "vc-cw-nav-row" });
			row.style.paddingInlineStart = "22px";
			row.createSpan({ cls: "vc-cw-nav-label", text: u.label });
			row.createSpan({ cls: "vc-cw-nav-count", text: String(counts.get(u.value) ?? 0) });
			if (this.source.kind === "usage" && this.source.value === u.value) row.addClass("is-active");
			row.addEventListener("click", () => this.pick({ kind: "usage", value: u.value }));
			this.attachScopeSelect(row, { kind: "usage", value: u.value });
		}
	}

	/**
	 * 「在读」分区：按「开始日期」的年/月/日**自适应**分组，默认展开。
	 *
	 * 自适应 = 全部集中在同一年时不出「年」这层（同月同理），
	 * 避免一堆只有一项的空壳层级。超期的在读在「全部在读」行上标出来。
	 */
	private renderReadingSection(parent: HTMLElement): void {
		const sec = parent.createDiv({ cls: "vc-cw-nav-section" });
		const head = sec.createDiv({ cls: "vc-cw-nav-row is-section" });
		const chev = head.createSpan({ cls: "vc-cw-nav-chev" });
		setIcon(chev, this.collapsed.has("reading") ? "chevron-right" : "chevron-down");
		const ico = this.navIco(head, "book-open");
		head.createSpan({ cls: "vc-cw-nav-label", text: "在读" });
		this.addSectionJump(head, "reading");
		head.addEventListener("click", () => this.toggleCollapse("reading"));
		if (this.collapsed.has("reading")) return;
		const list = sec.createDiv({ cls: "vc-cw-nav-tree" });

		const reading = filterBySource(this.items, { kind: "reading" });
		if (reading.length === 0) {
			list.createDiv({
				cls: "vc-cw-nav-empty",
				text: "还没有在读笔记 —— 在卡片 ⋯ 菜单里设为「在读」",
			});
			return;
		}
		const overdueN = reading.filter((it) => it.overdue).length;
		const mkLeaf = (label: string, count: number, src: CardSource, indent: string) => {
			const row = list.createDiv({ cls: "vc-cw-nav-row" });
			row.style.paddingInlineStart = indent;
			row.createSpan({ cls: "vc-cw-nav-label", text: label });
			row.createSpan({ cls: "vc-cw-nav-count", text: String(count) });
			if (this.source.kind === src.kind && (this.source.value ?? "") === (src.value ?? "")) {
				row.addClass("is-active");
			}
			row.addEventListener("click", () => this.pick(src));
			this.attachScopeSelect(row, src);
			return row;
		};
		mkLeaf(overdueN > 0 ? `全部在读（${overdueN} 超期）` : "全部在读", reading.length, { kind: "reading" }, "22px");
		// 日期桶用**嵌套容器**承载，和文件夹树同一套层级引导线。
		// 手算 paddingInlineStart 只能缩进、画不出线，层级会显得很散（用户 2026-10-12 反馈）。
		// ⚠️ 容器栈不变式：containers[d-1] = 第 d 层的父容器（list 本身是第 1 层的父）。
		//   进第 d 层前必须 pop 到栈深恰好 d —— 旧写法 `> depth + 1` 会把**同层的第二个日**
		//   塞进上一个日的子容器里（日套日、视觉上横着缩进一串，用户 2026-10-14 截图反馈）。
		const containers: HTMLElement[] = [list]; // 下标 = 层级深度 - 1
		// 2026-10-23：在读数月聚合的年/月桶原来**不能折叠**（只有分区整体能折）。
		// 折叠键独立命名 `reading:<桶key>`，与分区键 `reading` 区分开。
		const foldKeyOf = (key: string): string => `reading:${key}`;
		// 祖先被折叠 → 该桶整条不渲染（连同其子层），容器栈因此保持与可见层级一致
		const hiddenByParent = (key: string): boolean => {
			const [kind, val = ""] = key.split(":");
			if ((kind === "m" || kind === "d") && this.collapsed.has(`reading:y:${val.slice(0, 4)}`)) return true;
			if (kind === "d" && this.collapsed.has(`reading:m:${val.slice(0, 7)}`)) return true;
			return false;
		};
		for (const b of readingDateBuckets(reading)) {
			if (hiddenByParent(b.key)) continue;
			const depth = b.key.startsWith("y:") ? 1 : b.key.startsWith("m:") ? 2 : b.key.startsWith("d:") ? 3 : 0;
			while (containers.length > depth) containers.pop();
			// ⚠️ 有子层（年 / 月）的行必须加 **is-nest**：`.vc-cw-nav-row` 默认是
			// `display:flex; flex-direction:row`（给"内容直接放一行"的旧行用），
			// 子容器会被当成 flex 子项**并排横放** → 视觉上是「年 | 月 | 日」三列
			// （用户 2026-10-14 第二次反馈「在读还是横排」，根因就在这里）。
			// is-nest = flex column + padding 下沉到 .vc-cw-nav-main，与文件夹树同款。
			const hasKids = depth > 0 && depth < 3;
			const row = (containers[depth - 1] ?? list).createDiv({
				cls: "vc-cw-nav-row" + (hasKids ? " is-nest" : ""),
			});
			// is-nest 行：点击要绑在 main 上，否则点子层（月/日）也会顺带选中父桶
			const main = hasKids ? row.createDiv({ cls: "vc-cw-nav-main" }) : row;
			// 年/月桶给折叠箭头（点它只折叠，不选中 —— 否则"想看子项却跳到卡片区"）
			if (hasKids) {
				const foldKey = foldKeyOf(b.key);
				const chev = main.createSpan({ cls: "vc-cw-nav-chev" });
				setIcon(chev, this.collapsed.has(foldKey) ? "chevron-right" : "chevron-down");
				chev.addEventListener("click", (e) => {
					e.stopPropagation();
					this.toggleCollapse(foldKey);
				});
			}
			const bold = depth > 0 && depth < 3;
			main.createSpan({ cls: "vc-cw-nav-label" + (bold ? " is-bucket" : ""), text: b.label });
			main.createSpan({ cls: "vc-cw-nav-count", text: String(b.items.length) });
			const src: CardSource = { kind: "reading", value: b.key };
			if (this.source.kind === "reading" && this.source.value === b.key) row.addClass("is-active");
			main.addEventListener("click", (ev) => {
				ev.stopPropagation(); // 日桶嵌在月桶里，不拦会把"某天"覆盖成"某月"
				this.pick(src);
			});
			this.attachScopeSelect(main, src);
			if (hasKids) containers.push(row.createDiv({ cls: "vc-cw-nav-children" }));
		}
	}

	/**
	 * 「有未完成任务」/「最近编辑」分区：按顶层文件夹归组的叶子。
	 * 只归一层顶层文件夹 —— 再深就会变成一个和「文件夹」分区重复的树，
	 * 而且这两个分区天生条目多，深树会让导航栏失控。
	 */
	private renderGroupedLeafSection(
		parent: HTMLElement,
		opts: { id: string; label: string; icon: string; emptyText: string; kind: "task" | "recent" },
	): void {
		const items = filterBySource(this.items, { kind: opts.kind });
		// 2026-10-23：空分区也保留**分区头**（可点开）。原来整段 return，用户根本看不到
		// 「最近编辑」这个分区，会以为功能没做（他报的"最近编辑是空的"就是这个观感）。
		const sec = parent.createDiv({ cls: "vc-cw-nav-section" });
		const head = sec.createDiv({ cls: "vc-cw-nav-row is-section" });
		const chev = head.createSpan({ cls: "vc-cw-nav-chev" });
		setIcon(chev, this.collapsed.has(opts.id) ? "chevron-right" : "chevron-down");
		const ico = this.navIco(head, opts.icon);
		head.createSpan({ cls: "vc-cw-nav-label", text: opts.label });
		this.addSectionJump(head, opts.id);
		head.addEventListener("click", () => this.toggleCollapse(opts.id));
		if (this.collapsed.has(opts.id)) return;
		const list = sec.createDiv({ cls: "vc-cw-nav-tree" });
		// ⚠️ 2026-10-23 修：原来这里**无条件**渲染一行 "最近 7 天没有编辑"，
		// 哪怕下面已经有分组 —— 用户看到的"最近编辑是空的"就是这行字。空文案只在真的空时出现。
		if (items.length === 0) {
			list.createDiv({ cls: "vc-cw-nav-empty", text: opts.emptyText });
			return;
		}

		const mkLeaf = (label: string, count: number, value: string) => {
			const row = list.createDiv({ cls: "vc-cw-nav-row" });
			row.style.paddingInlineStart = "22px";
			const fi = row.createSpan({ cls: "vc-cw-nav-ico" });
			setIcon(fi, "folder");
			row.createSpan({ cls: "vc-cw-nav-label", text: label });
			row.createSpan({ cls: "vc-cw-nav-count", text: String(count) });
			const src: CardSource = { kind: opts.kind, value };
			if (this.source.kind === src.kind && (this.source.value ?? "") === value) row.addClass("is-active");
			row.addEventListener("click", () => this.pick(src));
			this.attachScopeSelect(row, src);
		};
		// 「全部」放最前，再按顶层文件夹
		const all = list.createDiv({ cls: "vc-cw-nav-row" });
		all.style.paddingInlineStart = "22px";
		all.createSpan({ cls: "vc-cw-nav-label", text: "全部" });
		all.createSpan({ cls: "vc-cw-nav-count", text: String(items.length) });
		if (this.source.kind === opts.kind && !this.source.value) all.addClass("is-active");
		all.addEventListener("click", () => this.pick({ kind: opts.kind }));
		this.attachScopeSelect(all, { kind: opts.kind });
		for (const g of topFolderGroups(items)) mkLeaf(g.label, g.count, g.value);
	}

	private renderMain(root: HTMLElement, mobile: boolean): void {
		const main = root.createDiv({ cls: "vc-cw-main" });
		// 移动端 main 常驻（导航是覆盖层，见 renderNav 注释），不再按 mobileDetail 隐藏
		// —— 隐藏会让右半屏留白（2026-10-13 用户反馈「交互后变成空白」）。

		// 目标文件已不存在 → 自动退出重构模式
		if (this.refactorFile && !this.app.vault.getAbstractFileByPath(this.refactorFile.path)) {
			this.refactorFile = null;
		}
		// 「重构模式」：主区直接嵌「笔记重构（大纲视图）」面板（与命令面板同一份实现）
		if (this.refactorFile) {
			// 早退分支必须把卡片流状态清干净（2026-10-14 P2）：否则 doRender 后续的
			// scrollToFocus / appendNextBatch 会往已脱离文档的旧 flowEl 里塞卡片，
			// toggleSelect 拿到的也是不可见的旧节点。
			this.renderRefactor(main, mobile);
			this.flowEl = null;
			this.cardEls.clear();
			this.renderList = [];
			this.rendered = 0;
			return;
		}

		// 工具栏
		const bar = main.createDiv({ cls: "vc-cw-toolbar" });
		// 桌面单面板模式：导航收起时，工具栏最左侧给「回到导航栏」按钮作为恢复入口。
		// 窄栏下点它 = 切到导航独占整块（卡片区隐藏），见 toggleNavPane / isNarrow。
		if (this.effectiveNavCollapsed() && !mobile) {
			const reopen = bar.createEl("button", { cls: "vc-cw-icon-btn vc-cw-nav-restore" });
			setIcon(reopen, "panel-left-open");
			reopen.title = "回到导航栏";
			reopen.setAttribute("aria-label", "回到导航栏");
			reopen.addEventListener("click", () => this.toggleNavPane());
		}
		if (mobile) {
			const back = bar.createEl("button", { cls: "vc-cw-back" });
			setIcon(back.createSpan({ cls: "vc-cw-back-ico" }), "chevron-left");
			back.createSpan({ text: "导航" });
			back.addEventListener("click", () => {
				this.mobileDetail = false;
				this.render();
			});
		}
		// 第 6 期：搜索框（含历史 datalist；N6 降级：索引未就绪时按标题/文件名即时匹配）
		// 搜索是**在当前范围内过滤**（不是全库），所以 placeholder 必须带上范围名，否则用户无从判断。
		const scope = this.scopeLabel();
		const scopeIsAll =
			this.source.kind === "all" && !this.onlySelected && !this.linkMode && !this.pluginLinkKind;
		const searchWrap = bar.createDiv({ cls: "vc-cw-search" });
		const input = searchWrap.createEl("input", {
			cls: "vc-cw-search-input",
			type: "text",
			placeholder: scopeIsAll ? "全库搜索正文…" : `在「${scope}」内搜索正文…`,
		});
		input.value = this.searchDraft ?? this.searchQuery;
		input.title = (scopeIsAll ? "全库搜索" : `在「${scope}」内搜索`) + "；回车记入搜索历史";
		const dl = searchWrap.createEl("datalist", { attr: { id: this.histId } });
		for (const h of this.searchHistory) dl.createEl("option", { value: h });
		input.setAttribute("list", this.histId);
		input.addEventListener("input", () =>
			this.onSearchInput(input.value, input.selectionStart ?? input.value.length),
		);
		input.addEventListener("keydown", (ev) => {
			if (ev.key === "Enter") this.commitSearchHistory(input.value);
		});
		if (this.searchQuery) {
			const clr = searchWrap.createEl("button", { cls: "vc-cw-search-clear" });
			setIcon(clr, "x");
			clr.title = "清除搜索";
			clr.addEventListener("click", () => {
				input.value = "";
				this.onSearchInput("", 0);
			});
		}

		bar.createSpan({ cls: "vc-cw-scope", text: scope });
		const shown = this.visibleItems();
		this.visibleOrder = shown.map((i) => i.path);
		const countEl = bar.createSpan({ cls: "vc-cw-count" });
		// 搜索时把「命中 N 张」写成「N / 范围内共 M 张」，让范围与搜索结果的关系一眼可见
		if (this.searchQuery) {
			const total = this.rangeCount();
			countEl.setText(`命中 ${fmtCount(shown.length)} 张 / 范围内 ${fmtCount(total)} 张`);
			countEl.title = `在「${scope}」内搜索「${this.searchQuery}」`;
		} else {
			countEl.setText(`${fmtCount(shown.length)} 张`);
		}

		const ctl = bar.createDiv({ cls: "vc-cw-controls" });
		// 搜索时排序被「相关性」接管（applySearch 先返回，sortCards 不执行），
		// 所以这里必须显式说明并禁用，否则用户点了排序/升降序却毫无反应（静默失效）。
		const searching = !!this.searchQuery;
		this.dropdown(ctl, searching ? "相关性" : "排序", SORT_ITEMS, this.sortField, (v) => {
			if (searching) {
				new Notice("搜索中按相关性排序；清除搜索框后可手动排序");
				return;
			}
			this.sortField = v as SortField;
			this.render();
		});
		const dirBtn = ctl.createEl("button", { cls: "vc-cw-icon-btn" });
		setIcon(dirBtn, this.sortDir === "desc" ? "arrow-down" : "arrow-up");
		dirBtn.title = searching ? "搜索中按相关性排序" : this.sortDir === "desc" ? "降序" : "升序";
		if (searching) dirBtn.disabled = true;
		dirBtn.addEventListener("click", () => {
			if (searching) return;
			this.sortDir = this.sortDir === "desc" ? "asc" : "desc";
			this.render();
		});
		this.dropdown(ctl, "分组", GROUP_ITEMS, this.groupDim, (v) => {
			this.groupDim = v as GroupDim;
			this.render();
		});
		// 批量开关
		const batchBtn = ctl.createEl("button", {
			cls: "vc-cw-icon-btn vc-cw-batch-btn" + (this.batchMode ? " is-on" : ""),
		});
		setIcon(batchBtn, "check-square");
		batchBtn.title = this.batchMode ? "退出批量" : "批量选择";
		batchBtn.addEventListener("click", () => this.toggleBatchMode());

		if (this.batchMode) this.renderBatchStrip(main);

		// 卡片流：分片渲染（大库只先画前几屏，滚动到底再续，避免一次性上千张卡顿）
		const flow = main.createDiv({ cls: "vc-cw-flow" });
		this.flowEl = flow;
		this.cardEls.clear();
		// 已选清单：强制「按来源」分组（组键 = 每张卡的来源一级），
		// 用户选的分组维度在退出已选后自动恢复（不写回 this.groupDim）。
		const dim: GroupDim = this.onlySelected ? "source" : this.groupDim;
		this.renderDim = dim;
		this.renderList = buildRenderList(shown, dim, (it) => this.selSourceTop(it));
		this.rendered = 0;
		flow.addEventListener("scroll", () => this.maybeLoadMore());
		if (shown.length === 0) {
			const empty = flow.createDiv({ cls: "vc-cw-empty" });
			if (this.searchQuery) {
				// 区分「范围里本来就没笔记」和「范围内没匹配到」——后者要能一键放宽到全库
				empty.createSpan({ text: `在「${scope}」内没有匹配「${this.searchQuery}」的笔记` });
				if (!scopeIsAll) {
					const widen = empty.createEl("button", { cls: "vc-cw-empty-btn" });
					widen.setText("改为全库搜索");
					widen.addEventListener("click", () => {
						// 走 pick()：连同双链/只看选中/卡片盒一起退出，导航高亮也跟着回到全库
						this.pick({ kind: "all", value: "", includeSubs: true });
						this.refocusInput(".vc-cw-search-input", this.searchQuery.length);
					});
				}
			} else {
				empty.createSpan({ text: "该范围暂无笔记" });
			}
			return;
		}
		this.appendNextBatch();
	}

	/** 分片追加下一批（组头算一条）。 */
	private appendNextBatch(): void {
		const flow = this.flowEl;
		if (!flow) return;
		const end = Math.min(this.rendered + BATCH, this.renderList.length);
		for (let i = this.rendered; i < end; i++) {
			const entry = this.renderList[i];
			if (entry.group !== undefined) {
				const gh = flow.createDiv({ cls: "vc-cw-group-head" });
				// 「按来源」分组时组头加「来自」前缀，免得和普通分组维度混了
				const label = this.renderDim === "source" ? `来自 ${entry.group}` : entry.group;
				gh.createSpan({ cls: "vc-cw-group-label", text: label });
				gh.createSpan({ cls: "vc-cw-group-count", text: String(entry.groupCount ?? 0) });
			} else if (entry.item) {
				flow.appendChild(this.buildCard(entry.item));
			}
		}
		this.rendered = end;
	}

	private maybeLoadMore(): void {
		const flow = this.flowEl;
		if (!flow || this.rendered >= this.renderList.length) return;
		if (flow.scrollTop + flow.clientHeight >= flow.scrollHeight - 240) this.appendNextBatch();
	}

	/** 惰性加载卡片摘要（只读正文前几行，缓存复用；读失败静默）。 */
	private async loadExcerpt(path: string, el: HTMLElement): Promise<void> {
		const cached = this.excerptCache.get(path);
		if (cached !== undefined) {
			el.setText(cached);
			return;
		}
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) return;
		try {
			const content = await this.app.vault.cachedRead(file);
			const text = extractExcerpt(content, 3);
			this.excerptCache.set(path, text);
			if (el.isConnected) el.setText(text);
		} catch (e) {
		  /* 读取失败不致命 */
		  swallow('views/card-workspace-view:silent', e)
		}
	}

	/** 第 6 期：搜索时把摘要替换为命中片段（N3 段内折叠：只显示一段 +「+N 处」）。 */
	private async loadSearchSnippet(
		path: string,
		el: HTMLElement,
		hit: { titleHits: number; bodyHits: number; firstPos: number },
	): Promise<void> {
		if (hit.bodyHits <= 0) {
			if (el.isConnected) el.setText(hit.titleHits > 0 ? "（命中标题 / 文件名）" : "");
			return;
		}
		const body = await this.readContent(path);
		if (body === null || !el.isConnected) return;
		const snips = findSnippets(body, splitTerms(this.searchQuery), 1);
		if (!el.isConnected) return;
		el.empty();
		if (snips.length === 0) {
			el.appendText("（命中正文）");
			return;
		}
		const s = snips[0];
		const before = s.text.slice(0, s.hitStart);
		const mark = s.text.slice(s.hitStart, s.hitStart + s.hitLength);
		const after = s.text.slice(s.hitStart + s.hitLength);
		el.appendText((s.hitStart > 0 ? "…" : "") + before);
		const m = el.createSpan({ cls: "vc-cw-snippet-mark" });
		m.setText(mark);
		el.appendText(after + (s.hitStart + s.hitLength < body.length ? "…" : ""));
		if (hit.bodyHits > 1) {
			const more = el.createSpan({ cls: "vc-cw-snippet-more" });
			more.setText(`  +${hit.bodyHits - 1} 处`);
		}
	}

	private buildCard(it: CardItem): HTMLElement {
		const card = createDiv({ cls: "vc-cw-card" });
		card.tabIndex = 0;
		// 批量模式下卡片是「可勾选项」：role=checkbox + aria-checked 才是有效 ARIA
		// （原来 role=button 上挂 aria-checked，读屏软件会直接忽略——P3 修复）
		card.setAttribute("role", this.batchMode ? "checkbox" : "button");
		if (this.batchMode) {
			const on0 = this.selected.has(it.path);
			card.setAttribute("aria-checked", String(on0));
			card.setAttribute("aria-label", it.title);
		}
		// 从导航区「搜文件」定位过来的那张卡，高亮标出（范围仍是整个文件夹，不塌缩）
		if (this.focusPath === it.path) card.addClass("is-focus");
		// 第 6 期：搜索命中信息（决定徽标 + 片段）
		const hit = this.searchResults.get(it.path);
		if (this.batchMode) {
			const on = this.selected.has(it.path);
			card.addClass("is-batch");
			card.toggleClass("is-selected", on);
		}
		this.cardEls.set(it.path, card);
		card.addEventListener("click", (ev) => {
			if (!this.batchMode) {
				void this.openCard(it.path);
				return;
			}
			// 批量模式（2026-10-14 重做，用户原话「都没法跳转了，只能点更多里的新标签页打开」）：
			//  ① 点左上角**勾选框** = 只勾选，绝不打开（框的点击区比整卡小，不会误触）；
			//  ② Shift+点 = 从锚点连选（保持）；
			//  ③ Ctrl/Cmd+点 = 临时勾选/取消（默认「点开」模式下的勾选手势）；
			//  ④ 其余点击 = **打开笔记**（默认，见设置 cwBatchClickOpen）；
			//     设置关掉时退回旧行为（点卡片即勾选）——两种习惯都伺候。
			if ((ev.target as HTMLElement).closest(".vc-cw-check")) {
				this.toggleSelect(it.path);
				return;
			}
			if (ev.shiftKey && this.selectAnchor) {
				this.selectRange(this.selectAnchor, it.path);
				return;
			}
			if (this.plugin.settings.cwBatchClickOpen === false || ev.ctrlKey || ev.metaKey) {
				this.toggleSelect(it.path);
				return;
			}
			void this.openCard(it.path);
		});
		card.addEventListener("keydown", (ev) => {
			// Enter 和 Space 都能激活（Space 还要 preventDefault，否则会滚动卡片流容器）
			if (ev.key !== "Enter" && ev.key !== " ") return;
			ev.preventDefault();
			if (!this.batchMode) {
				void this.openCard(it.path);
				return;
			}
			if (this.plugin.settings.cwBatchClickOpen === false) this.toggleSelect(it.path);
			else void this.openCard(it.path);
		});

		const top = card.createDiv({ cls: "vc-cw-card-top" });
		if (this.batchMode) {
			setIcon(
				top.createSpan({ cls: "vc-cw-check" }),
				this.selected.has(it.path) ? "check-square" : "square",
			);
		}
		const ico = top.createSpan({ cls: "vc-cw-card-ico" });
		setIcon(ico, "file-text");
		top.createSpan({ cls: "vc-cw-card-title", text: it.title });
		const more = top.createEl("button", { cls: "vc-cw-card-more" });
		setIcon(more, "more-horizontal");
		more.title = "更多操作";
		more.addEventListener("click", (ev) => {
			ev.stopPropagation();
			this.cardMenu(ev, it);
		});
		// 第 6 期：命中数徽标（N1）；≥3 处用强调色
		if (hit) {
			const total = hit.titleHits + hit.bodyHits;
			const badge = top.createSpan({ cls: "vc-cw-card-hits" + (total >= 3 ? " is-hot" : "") });
			badge.setText(`${total} 处`);
			badge.title = `标题 ${hit.titleHits} 处 · 正文 ${hit.bodyHits} 处`;
		}

		// 摘要：惰性读正文前几行（缓存复用）；搜索时改为命中片段（N3 段内折叠）；
		// 三插件联动条目直接用对方数据里的摘要，不读盘。
		const excerpt = card.createDiv({ cls: "vc-cw-card-excerpt" });
		if (it.linkKind && it.excerpt) excerpt.setText(it.excerpt);
		else if (hit) void this.loadSearchSnippet(it.path, excerpt, hit);
		else void this.loadExcerpt(it.path, excerpt);

		// 2026-12-05（#19 定稿档 09）：标签 chip —— 每卡最多 3 个，多的折成「+N」。
		// 只读 metadataCache，不读正文、不阻塞滚动；命中数（`N 处`）按同一段时不重复放两排。
		const tagFile = this.app.vault.getAbstractFileByPath(it.path);
		if (tagFile instanceof TFile) {
			const tags = getNoteTags(this.app, tagFile);
			if (tags.length) {
				const tagRow = card.createDiv({ cls: "vc-cw-card-tags" });
				tags.slice(0, 3).forEach((tg) => {
					tagRow.createSpan({ cls: "vc-cw-tag-chip", text: `#${tg}` });
				});
				if (tags.length > 3) {
					const moreTag = tagRow.createSpan({ cls: "vc-cw-tag-chip is-more", text: `+${tags.length - 3}` });
					moreTag.title = tags.slice(3).map((x) => `#${x}`).join("  ");
				}
			}
		}

		const meta = card.createDiv({ cls: "vc-cw-card-meta" });
		// 已选模式：卡片首位显示「来源」（在哪个范围选的；只上溯一级，如 `收件箱` / `#标签`）。
		// 没记录（旧会话/老数据）就退回父文件夹一级 —— 用户 2026-10-14：跨范围选完看不出哪些区域已有选择。
		if (this.onlySelected) {
			// 来源徽标：只上溯一级（收件箱 / #标签）；跨范围勾选时每张卡显示各自的来源
			meta.createSpan({ cls: "vc-cw-badge-link", text: this.selSourceTop(it) });
		}
		// 三插件联动条目：来源徽标置顶（它没有 mtime/字数等本库口径数据）
		if (it.linkKind) {
			meta.createSpan({ cls: "vc-cw-badge-link", text: PLUGIN_LINK_LABEL[it.linkKind] });
		}
		meta.createSpan({ text: timeLabel(it.mtime) });
		meta.createSpan({ cls: "vc-cw-dot", text: "·" });
		meta.createSpan({ text: `${fmtCount(this.plugin.wordScanner?.get(it.path) ?? 0)} 字` });
		if (it.incompletePct >= 0) {
			meta.createSpan({ cls: "vc-cw-dot", text: "·" });
			meta.createSpan({ cls: "vc-cw-badge-inc", text: `未完成 ${it.incompletePct}%` });
		}
		if (it.read) {
			meta.createSpan({ cls: "vc-cw-dot", text: "·" });
			meta.createSpan({ cls: "vc-cw-badge-read", text: "已读" });
		}
		if (it.usageToday > 0) {
			meta.createSpan({ cls: "vc-cw-dot", text: "·" });
			meta.createSpan({ cls: "vc-cw-badge-today", text: "今日读过" });
		}
		return card;
	}

	private cardMenu(ev: MouseEvent, it: CardItem): void {
		const file = this.app.vault.getAbstractFileByPath(it.path);
		if (!(file instanceof TFile)) return;
		const menu = new Menu();
		// 打开（4 式）
		menu.addItem((i) =>
			i.setTitle("在当前窗口打开").setIcon("file").onClick(() => {
				void this.app.workspace.getLeaf(false).openFile(file);
			}),
		);
		menu.addItem((i) =>
			i.setTitle("在新标签页打开").setIcon("file-plus").onClick(() => {
				void this.app.workspace.getLeaf("tab").openFile(file);
			}),
		);
		menu.addItem((i) =>
			i.setTitle("在右侧分栏打开").setIcon("separator-vertical").onClick(() => {
				void this.app.workspace.getLeaf("split", "vertical").openFile(file);
			}),
		);
		if (!Platform.isMobile) {
			menu.addItem((i) =>
				i.setTitle("在新窗口打开").setIcon("external-link").onClick(() => {
					void this.app.workspace.getLeaf("window").openFile(file);
				}),
			);
		}
		menu.addSeparator();
		// 文件
		menu.addItem((i) =>
			i.setTitle("创建副本").setIcon("copy").onClick(() => void this.duplicateFile(file)),
		);
		menu.addItem((i) =>
			i.setTitle("移动文件到…").setIcon("folder-input").onClick(() => void this.moveFile(file)),
		);
		menu.addSeparator();
		// 组织：加入卡片盒（二级菜单）/ 移出当前盒
		const boxes = this.plugin.settings.cwBoxes ?? [];
		if (boxes.length) {
			menu.addItem((i) =>
				i
					.setTitle("加入卡片盒…")
					.setIcon("package")
					.onClick((evt) => {
						const m = new Menu();
						for (const b of boxes) {
							m.addItem((x) => x.setTitle(b.name).onClick(() => void this.boxAdd(b, it.path)));
						}
						m.showAtMouseEvent(evt as MouseEvent);
					}),
			);
		}
		const box = this.activeBox();
		if (box) {
			menu.addItem((i) =>
				i.setTitle("移出此卡片盒").setIcon("package-minus").onClick(() => void this.boxRemove(box, it.path)),
			);
		}
		menu.addSeparator();
		// 复制
		menu.addItem((i) =>
			i.setTitle("复制标题").setIcon("clipboard").onClick(() => void this.copyText(it.title)),
		);
		menu.addItem((i) =>
			i.setTitle("复制内容").setIcon("clipboard").onClick(() => {
				void this.app.vault.read(file).then((t) => this.copyText(t));
			}),
		);
		menu.addItem((i) =>
			i.setTitle("复制标题和内容").setIcon("clipboard").onClick(() => {
				void this.app.vault.read(file).then((t) => this.copyText(`${it.title}\n\n${t}`));
			}),
		);
		menu.addSeparator();
		// 元数据：复用现成「批量属性」模态（单篇 = 批量）。标题把四个操作写全，
		// 并指定 kind —— 否则标签和属性两个入口打开的是同一页（用户看不清能干什么）。
		menu.addItem((i) =>
			i.setTitle("标签：添加 / 删除 / 重命名…").setIcon("tag").onClick(() => openBulkPropsFor(this.plugin, [file], "add", undefined, "tag")),
		);
		menu.addItem((i) =>
			i.setTitle("属性：添加 / 删除 / 修改值 / 重命名…").setIcon("list").onClick(() => openBulkPropsFor(this.plugin, [file], "add", undefined, "property")),
		);
		menu.addSeparator();
		// 阅读状态（我方增补，对接现有阅读状态体系）
		for (const st of ["已读", "在读", "未读"] as const) {
			menu.addItem((i) =>
				i.setTitle(`设为${st}`).setIcon("book-check").onClick(async () => {
					try {
						await setReadingStatus(this.app, file, st);
						// 写入属性后显式标脏（不等 metadata 事件，避免短窗口内读到旧阅读状态）
						this.invalidateItems();
						this.schedule();
					} catch (e) {
						new Notice(`设置失败：${e instanceof Error ? e.message : String(e)}`);
					}
				}),
			);
		}
		menu.addSeparator();
		menu.addItem((i) =>
			i.setTitle("笔记重构（大纲 · 本视图）").setIcon("list-tree").onClick(() => {
				this.openRefactor(file);
			}),
		);
		menu.addItem((i) =>
			i.setTitle("笔记重构（大纲 · 弹窗）").setIcon("app-window").onClick(() => {
				new NoteRefactorOutlineModal(this.plugin, file).open();
			}),
		);
		menu.addItem((i) =>
			i.setTitle("重命名…").setIcon("pencil").onClick(() => void this.renameFile(file)),
		);
		menu.addItem((i) =>
			i.setTitle("删除").setIcon("trash-2").setWarning(true).onClick(() => {
				void this.app.fileManager.promptForDeletion(file);
			}),
		);
		menu.showAtMouseEvent(ev);
	}

	private async copyText(text: string): Promise<void> {
		try {
			await navigator.clipboard.writeText(text);
			new Notice("已复制");
		} catch {
			new Notice("复制失败");
		}
	}

	private async duplicateFile(file: TFile): Promise<void> {
		const dir = file.parent?.path ?? "";
		const target = dir ? `${dir}/${file.basename} 副本.md` : `${file.basename} 副本.md`;
		try {
			await this.app.vault.copy(file, target);
		} catch (e) {
			new Notice(`创建副本失败：${e instanceof Error ? e.message : String(e)}`);
		}
	}

	private async moveFile(file: TFile): Promise<void> {
		const cur = file.parent?.path ?? "";
		const dir = window.prompt("移动到文件夹（库内相对路径，留空 = 库根）", cur);
		if (dir === null) return;
		const target = dir ? `${dir}/${file.name}` : file.name;
		if (target === file.path) return;
		try {
			await this.app.fileManager.renameFile(file, target);
		} catch (e) {
			new Notice(`移动失败：${e instanceof Error ? e.message : String(e)}`);
		}
	}

	private async renameFile(file: TFile): Promise<void> {
		const next = window.prompt("新文件名", file.basename);
		if (!next || next === file.basename) return;
		const dir = file.parent?.path ?? "";
		const target = dir ? `${dir}/${next}.md` : `${next}.md`;
		try {
			await this.app.fileManager.renameFile(file, target);
		} catch (e) {
			new Notice(`重命名失败：${e instanceof Error ? e.message : String(e)}`);
		}
	}

	private async openCard(path: string): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) return;
		// 记住打开用的 leaf：jumpTo* 要往**这个** leaf 的编辑器里跳，
		// 不能事后再 getLeaf(false)（那时最活跃 leaf 可能已经变了——跳顶部就是这么来的）。
		const leaf = this.app.workspace.getLeaf(false);
		await leaf.openFile(file);
		// 三插件联动条目：落到文件内具体行（星标块行号 / 收藏标题行 / 路标行）
		const line = this.linkLineOf(path);
		if (line !== null) {
			await this.jumpToLine(leaf, file, line, this.linkTitleOf(path));
			return;
		}
		// N4 片段直达：搜索时把光标定位到首个命中行（搜索闭环）
		const hit = this.searchResults.get(path);
		if (hit && hit.firstPos >= 0) await this.jumpToHit(leaf, file, hit.firstPos);
	}

	/** 当前联动范围里该文件的行号（不在联动范围 / 无行号 → null）。 */
	private linkLineOf(path: string): number | null {
		const it = this.linkItemOf(path);
		return it && it.line !== undefined && it.line >= 0 ? it.line : null;
	}

	/** 当前联动范围里该文件的标题（用于行号纠偏时的内容比对）。 */
	private linkTitleOf(path: string): string {
		return this.linkItemOf(path)?.title ?? "";
	}

	private linkItemOf(path: string): CardItem | undefined {
		if (!this.pluginLinkKind) return undefined;
		return (this.pluginLinkCache.get(this.pluginLinkKind) ?? []).find((x) => x.path === path);
	}

	/**
	 * 打开笔记后把编辑光标移到指定行，并滚动进视野。
	 *
	 * 行号来源：星标高亮块 / 收藏大纲 / 阅读路标，三者都是 **0 基**行号
	 * （已实测：高亮块 streamParser `for(i=0…) processLine(lines[i], i)`；
	 *  大纲收藏 spec.line 与 shiftLines 的 `Math.max(0, line+delta)` 语义一致）。
	 * 但文件在收藏之后被编辑过会**漂移**，所以先用正文做纠偏（见 resolveJumpLine）。
	 */
	private async jumpToLine(leaf: WorkspaceLeaf, file: TFile, line: number, hint: string): Promise<void> {
		try {
			const body = await this.app.vault.cachedRead(file);
			const target = this.resolveJumpLine(body.split("\n"), line, hint);
			const editor = await this.awaitEditor(leaf, target + 1);
			if (!editor) return;
			// 双保险：clamp 到文档范围内（CM6 对越界 selection 不一定容错）
			const last = Math.max(0, editor.lineCount() - 1);
			const row = Math.max(0, Math.min(target, last));
			editor.setCursor(row, 0);
			editor.scrollIntoView?.(
				{ from: { line: row, ch: 0 }, to: { line: row, ch: 0 } },
				true,
			);
		} catch (e) {
		  /* 取不到编辑器就静默，不阻断打开 */
		  swallow('views/card-workspace-view:silent', e)
		}
	}

	/**
	 * 行号纠偏：先看原行像不像（去掉 markdown 记号与空白后包含提示语），
	 * 不像就在 ±12 行里找，再找不到就全文找第一条包含的，最后才退回原行号。
	 * （宁可跳到附近，也不要静默跳回文档顶部——用户 2026-10-14 明确反馈。）
	 */
	private resolveJumpLine(lines: string[], line: number, hint: string): number {
		const clamped = Math.max(0, Math.min(line, lines.length - 1));
		const key = (s: string) => s.replace(/[#>*\-+\s`[\]()]/g, "");
		const want = key(hint).slice(0, 12);
		if (!want) return clamped;
		const hitLine = (s: string) => s.includes(want) || key(s).includes(want);
		const hit = (i: number) => hitLine(lines[i] ?? "");
		if (hit(clamped)) return clamped;
		for (let d = 1; d <= 12; d++) {
			for (const i of [clamped - d, clamped + d]) {
				if (i >= 0 && i < lines.length && hit(i)) return i;
			}
		}
		const idx = lines.findIndex(hitLine);
		return idx >= 0 ? idx : clamped;
	}

	/**
	 * 等编辑器**内容就绪**再返回。
	 * openFile() 只保证视图已挂上；Live Preview 下正文是异步装进 CM6 的
	 * （lineCount 会从 0 开始涨）。过早 setCursor 会被随后的装载冲掉 → 视觉上就是"跳到文档顶部"。
	 * 最多等 1.5s（15×100ms）；内容一直不齐也返回当前 editor，由调用方 clamp 行号。
	 */
	private async awaitEditor(leaf: WorkspaceLeaf, minLines: number): Promise<Editor | null> {
		let fallback: Editor | null = null;
		for (let i = 0; i < 15; i++) {
			const view = leaf.view as unknown as { editor?: Editor };
			const editor = view?.editor;
			if (!editor) {
				await new Promise<void>((r) => setTimeout(r, 100));
				continue;
			}
			fallback = editor;
			try {
				if (editor.lineCount() >= minLines) return editor;
			} catch {
				return editor;
			}
			await new Promise<void>((r) => setTimeout(r, 100));
		}
		return fallback;
	}

	/** 打开笔记后把编辑光标移到命中字符所在行。 */
	private async jumpToHit(leaf: WorkspaceLeaf, file: TFile, pos: number): Promise<void> {
		try {
			const body = await this.app.vault.cachedRead(file);
			const line = body.slice(0, pos).split("\n").length - 1;
			const editor = await this.awaitEditor(leaf, line + 1);
			if (!editor) return;
			const row = Math.max(0, Math.min(line, editor.lineCount() - 1));
			editor.setCursor(row, 0);
			editor.scrollIntoView?.({ from: { line: row, ch: 0 }, to: { line: row, ch: 0 } }, true);
		} catch (e) {
		  /* 取不到编辑器就静默，不阻断打开 */
		  swallow('views/card-workspace-view:silent', e)
		}
	}

	private dropdown(
		parent: HTMLElement,
		label: string,
		options: Array<{ value: string; label: string }>,
		current: string,
		onChange: (v: string) => void,
	): void {
		const wrap = parent.createDiv({ cls: "vc-cw-dd" });
		wrap.createSpan({ cls: "vc-cw-dd-label", text: label });
		const sel = wrap.createEl("select", { cls: "dropdown" });
		for (const o of options) sel.createEl("option", { value: o.value, text: o.label });
		sel.value = current;
		sel.addEventListener("change", () => onChange(sel.value));
	}

	/**
	 * 重渲染会把输入框连 DOM 一起销毁（`root.empty()`）。不把焦点还回去的话，
	 * 用户每敲一下（防抖 200ms 后）就失焦，根本没法连续输入 —— 这里按选择器找回新输入框并复位光标。
	 */
	private refocusInput(sel: string, caret: number): void {
		const el = this.rootEl?.querySelector<HTMLInputElement>(sel);
		if (!el) return;
		// 只在「焦点没被用户移到别处」时才抢回来（2026-10-14 P3）：旧写法无条件 focus，
		// 用户在防抖 200ms 窗口里点了卡片/按钮，焦点会被强行拽回搜索框。
		// 输入框刚被 root.empty() 销毁时 activeElement 会退成 body，这时才该还焦点。
		const ae = document.activeElement;
		if (ae && ae !== document.body) return;
		el.focus();
		try {
			el.setSelectionRange(caret, caret);
		} catch (e) {
		  /* 少数输入类型不支持选区，忽略 */
		  swallow('views/card-workspace-view:silent', e)
		}
	}

	/** 搜索输入（200ms 防抖）；清空时顺带清掉命中缓存。`caret` 用于重渲染后复位光标。 */
	private searchTimer: number | null = null;
	private onSearchInput(value: string, caret: number): void {
		if (this.searchTimer !== null) window.clearTimeout(this.searchTimer);
		const v = value;
		this.searchDraft = v; // 立即记下，防止中途重绘把输入回滚
		this.searchTimer = window.setTimeout(() => {
			this.searchTimer = null;
			this.searchQuery = v;
			this.searchDraft = null; // 已提交，draft 作废
			// 换词/清空都要作废上一轮：命中集置空让下一次渲染重跑搜索，
			// 并作废还在飞的正文扫描（token 自增），否则旧结果会覆盖新结果。
			this.searchScanToken++;
			this.searchResults.clear();
			this.searchMatched = null;
			this.searchOrder = [];
			this.render();
			this.refocusInput(".vc-cw-search-input", caret);
		}, 200);
	}

	/** 把一条查询记入搜索历史（去重、最近在前、最多 10）。 */
	private commitSearchHistory(value: string): void {
		const v = value.trim();
		if (!v) return;
		this.searchHistory = [v, ...this.searchHistory.filter((x) => x !== v)].slice(0, 10);
		this.plugin.settings.cwSearchHistory = [...this.searchHistory];
		void this.plugin.saveSettings();
	}

	private pick(src: CardSource, focus?: { focusPath: string; scrollTo: string }): void {
		this.source = src;
		this.linkMode = null;
		this.pluginLinkKind = null; // 换到普通范围就退出三插件联动
		this.activeBoxId = null;
		this.onlySelected = false;
		this.refactorFile = null;
		this.focusPath = focus?.focusPath ?? null; // 手动换范围就不再保留上一次的定位高亮
		this.pendingScrollPath = focus?.scrollTo ?? null;
		// 换了范围，上一轮的搜索命中集作废（下次渲染按新范围重跑）
		this.searchMatched = null;
		this.searchScanToken++;
		if (Platform.isMobile) this.mobileDetail = true;
		this.render();
	}

	private toggleCollapse(key: string): void {
		if (this.collapsed.has(key)) this.collapsed.delete(key);
		else this.collapsed.add(key);
		this.persistCollapsed(); // 内部会广播 → 本面板与其它面板一起只重画导航列
	}

	/**
	 * 折叠集合落盘（跨会话保留）。失败只静默——折叠状态丢了不该挡住视图。
	 *
	 * ⚠️ 合并写入：saveSettings() 是整份 settings 序列化 + 写盘，原来每点一次箭头就写一次
	 * （冒泡场景一次手势写好几遍），连点折叠会拖慢视图。现在 400ms 内合并成一次。
	 */
	private persistCollapsed(): void {
		// 共享集合：其它面板订阅了广播，改完立刻用同一份数据重画（不会再各写各的）
		this.plugin.settings.cwCollapsed = [...this.collapsed];
		this.plugin.emitCollapsedChanged();
		if (this.persistTimer !== null) return;
		this.persistTimer = window.setTimeout(() => {
			this.persistTimer = null;
			this.flushCollapsed();
		}, 400);
	}

	/** 立即落盘（关视图 / 真正需要一致性时用）。 */
	private flushCollapsed(): void {
		try {
			this.plugin.settings.cwCollapsed = [...this.collapsed];
			void this.plugin.saveSettings();
		} catch (e) {
		  /* 忽略：折叠状态是非关键状态 */
		  swallow('views/card-workspace-view:silent', e)
		}
	}

	/** 全部分区 + 全部分区内节点是否都处于折叠态。 */
	private allCollapsedKeys(): string[] {
		const keys: string[] = [];
		for (const s of CW_NAV_SECTIONS) keys.push(s.id);
		// 「已选文件」是内部行、不在 CW_NAV_SECTIONS 里；漏掉它会让「折叠全部」留一条展开的分区
		keys.push("selectedfiles");
		const walk = (nodes: NavNode[], kind: "folder" | "tag") => {
			for (const n of nodes) {
				if (n.children.length > 0) keys.push(`${kind}:${n.value}`);
				walk(n.children, kind);
			}
		};
		walk(this.folderTree(), "folder");
		walk(this.tagTree(), "tag");
		// 属性树的节点 key（属性名级；值行无子孙，不需要）
		for (const n of this.plugin.settings.cwPropertyTree ?? []) {
			if (n && n.trim()) keys.push(`property:${n}`);
		}
		// 在读的年/月桶（渲染侧键是 `reading:<桶key>`，与分区键 `reading` 不同）。
		// 漏掉这一段 → 「折叠全部」折不动在读的年月（2026-10-23 复审）。
		for (const b of readingDateBuckets(filterBySource(this.items, { kind: "reading" }))) {
			if (b.key.startsWith("y:") || b.key.startsWith("m:")) keys.push(`reading:${b.key}`);
		}
		return keys;
	}

	/** 展开全部：清空折叠集合。 */
	private expandAll(): void {
		this.collapsed.clear();
		this.persistCollapsed();
	}

	/**
	 * 折叠全部，但**保留当前选中项的祖先链可见**。
	 * 否则选中项自己也被折进去 → 用户看不到自己在哪，会以为视图坏了
	 * （参考插件也踩过，专门有「因 X 隐藏，请先恢复父项」的提示）。
	 */
	private collapseAll(): void {
		const keep = collapseKeepKeys(this.source);
		const next = new Set<string>();
		for (const k of this.allCollapsedKeys()) if (!keep.has(k)) next.add(k);
		// 共享集合必须**原地**改：换成新实例的话其它面板还指着旧 Set，广播过去也看不到变化
		this.collapsed.clear();
		for (const k of next) this.collapsed.add(k);
		this.persistCollapsed();
	}

	// ── 批量选择 ──

	private toggleBatchMode(): void {
		this.batchMode = !this.batchMode;
		if (!this.batchMode) {
			this.selected.clear();
			this.selectedFrom.clear();
			this.onlySelected = false;
			this.selectAnchor = null;
		}
		this.render();
	}

	/**
	 * 选中原语（2026-10-14 P0 修复：selected 与 selectedFrom 是两套必须同进同退的
	 * 平行状态，历史上有 6 个写入点各自 `selected.add`，漏写 selectedFrom 会让
	 * 来源徽标 / 分组 / 来源树 ✓N 全部失真）。**今后只准走这两个方法**。
	 */
	private addSelected(path: string): void {
		if (this.selected.has(path)) return;
		this.selected.add(path);
		// 记下「在哪选的」：已选清单按来源分组、来源树挂 ✓N、卡片徽标都用它
		this.selectedFrom.set(path, this.currentSelSource());
	}

	/** 取消选中原语：两个 Map 一起删，避免幽灵计数。 */
	private removeSelected(paths: Iterable<string>): void {
		for (const p of paths) {
			this.selected.delete(p);
			this.selectedFrom.delete(p);
		}
	}

	/** 剪掉已不存在的路径（批量移动/删除/重构后调用，防止计数虚高）。 */
	private pruneSelected(): void {
		for (const p of [...this.selected]) {
			if (!this.app.vault.getAbstractFileByPath(p)) this.removeSelected([p]);
		}
	}

	private toggleSelect(path: string): void {
		if (this.selected.has(path)) {
			this.removeSelected([path]);
		} else {
			this.addSelected(path);
		}
		this.selectAnchor = path;
		// 就地更新：只改这一张卡 + 计数，不整表重建
		const el = this.cardEls.get(path);
		if (this.onlySelected && !this.selected.has(path)) {
			// 「只看已选」下取消勾选：组头计数会过期（P2），已选清单通常不大，直接整表重渲染
			this.render();
			return;
		}
		if (el) {
			const on = this.selected.has(path);
			el.toggleClass("is-selected", on);
			el.setAttribute("aria-checked", String(on));
			const box = el.querySelector<HTMLElement>(".vc-cw-check");
			if (box) setIcon(box, on ? "check-square" : "square");
		}
		this.updateBatchCount();
		// 选中后让导航对齐：自动展开有已选内容的文件夹/标签（防抖，不抢滚动）
		this.scheduleRevealSelection();
	}

	/** Shift 连选：把锚点到目标之间（按当前可见顺序）全部选中。 */
	private selectRange(from: string, to: string): void {
		const a = this.visibleOrder.indexOf(from);
		const b = this.visibleOrder.indexOf(to);
		if (a < 0 || b < 0) {
			this.toggleSelect(to);
			return;
		}
		const [lo, hi] = a <= b ? [a, b] : [b, a];
		for (let i = lo; i <= hi; i++) this.addSelected(this.visibleOrder[i]);
		this.render();
		this.scheduleRevealSelection();
	}

	private selectAll(): void {
		for (const it of this.visibleItems()) this.addSelected(it.path);
		this.render();
		this.scheduleRevealSelection();
	}

	private clearSelection(): void {
		this.selected.clear();
		this.selectedFrom.clear();
		this.onlySelected = false;
		this.render();
	}

	private updateBatchCount(): void {
		const n = String(this.selected.size);
		this.rootEl?.querySelectorAll(".vc-cw-selcount").forEach((el) => (el as HTMLElement).setText(n));
		const leaf = this.rootEl?.querySelector<HTMLElement>(".vc-cw-sel-leaf");
		leaf?.toggleClass("is-hidden", this.selected.size === 0);
	}

	/** 某范围覆盖的笔记路径。 */
	private scopePaths(src: CardSource): string[] {
		return filterBySource(this.items, src).map((i) => i.path);
	}

	private isScopeAllSelected(src: CardSource): boolean {
		const paths = this.scopePaths(src);
		return paths.length > 0 && paths.every((p) => this.selected.has(p));
	}

	/** 导航行勾选框：整范围切换选中。 */
	private toggleScope(src: CardSource): void {
		if (this.isScopeAllSelected(src)) this.deselectScope(src);
		else this.selectScope(src);
	}

	/** 批量选中此范围（勾选框 / 右键菜单）：进入批量模式并跳到卡片页。 */
	private selectScope(src: CardSource): void {
		for (const p of this.scopePaths(src)) this.addSelected(p);
		this.batchMode = true;
		// 手机上**不**自动关导航层：用户刚勾完范围，正需要看导航里的 ✓N 和展开区域
		this.render();
		this.scheduleRevealSelection();
		new Notice(`已选中 ${this.selected.size} 篇`);
	}

	private deselectScope(src: CardSource): void {
		// 必须走 removeSelected：只删 selected 不删 selectedFrom 的话，
		// 导航节点上的 ✓N 会变成幽灵计数（selTreeCounts 只遍历 selectedFrom）。
		this.removeSelected(this.scopePaths(src));
		this.render();
		this.scheduleRevealSelection();
	}

	private selectedFiles(): TFile[] {
		const out: TFile[] = [];
		for (const p of this.selected) {
			const f = this.app.vault.getAbstractFileByPath(p);
			if (f instanceof TFile) out.push(f);
		}
		return out;
	}

	/** 已选内容涉及的导航祖先键（规则见 core/card-source 的 selectionNavKeys）。 */
	private selectionAncestorKeys(): string[] {
		return selectionNavKeys(this.items, this.selected);
	}

	/** 选中变化后（防抖 180ms）自动展开「有已选内容」的区域，不抢滚动。 */
	private scheduleRevealSelection(): void {
		if (this.revealTimer !== null) window.clearTimeout(this.revealTimer);
		this.revealTimer = window.setTimeout(() => {
			this.revealTimer = null;
			// 自动展开 + **顺带定位**：只展开不滚动，用户照样看不出是哪一行（2026-10-23 反馈）
			this.revealSelection(true);
		}, 180);
	}

	/**
	 * 让用户"在导航里看见选中在哪"：展开相关祖先；`scroll` 时并把最深一处滚进视野。
	 * 只动折叠态，**不改当前筛选范围** —— 不是把视角拽走，而是让导航对齐已选。
	 */
	private revealSelection(scroll: boolean): void {
		if (this.selected.size === 0) {
			if (scroll) new Notice("还没有选中任何笔记");
			return;
		}
		const keys = this.selectionAncestorKeys();
		if (keys.length === 0) return;
		let changed = false;
		for (const k of keys) if (this.collapsed.delete(k)) changed = true;
		if (changed) this.persistCollapsed(); // 内部广播 → 各面板只重画导航列
		if (!scroll) return;
		// 导航收起来时滚了也看不见（offsetParent 为 null），干脆不滚
		const nav = this.rootEl?.querySelector<HTMLElement>(":scope > .vc-cw-nav");
		if (!nav || nav.offsetParent === null) return;
		// 已选文件在导航里有行（文件夹下自动铺出来的）→ 直接滚到那一篇，比滚到文件夹更准
		const firstPath = [...this.selected][0];
		const fileRow = firstPath
			? nav.querySelector<HTMLElement>(
					`.vc-cw-nav-file[data-nav-file="${firstPath.replace(/"/g, '\\"')}"]`,
				)
			: null;
		if (fileRow) {
			this.highlightRow(fileRow);
			return;
		}
		const target = keys
			.filter((k) => k.startsWith("folder:") || k.startsWith("tag:"))
			.sort((a, b) => b.length - a.length)[0];
		if (target) this.scrollToNavKey(target);
	}

	/** 滚进视野 + 短暂描边（否则"定位到了"用户也看不出来）。 */
	private highlightRow(row: HTMLElement): void {
		row.scrollIntoView({ block: "nearest" });
		row.addClass("is-revealed");
		window.setTimeout(() => row.removeClass("is-revealed"), 1400);
	}

	/** 把某行滚进视野并短暂高亮（否则"定位到了"用户也看不出来）。 */
	private scrollToNavKey(key: string): void {
		const row = this.rootEl?.querySelector<HTMLElement>(
			`.vc-cw-nav-row[data-nav-key="${key.replace(/"/g, '\\"')}"]`,
		);
		if (!row) return;
		this.highlightRow(row);
	}

	/**
	 * 批量标签/属性入口。
	 *
	 * 历史上这里只有两个按钮「标签…」「属性…」，且**都**调同一个 openBulkPropsFor(…, "add")：
	 * 既分不出标签和属性，也完全看不出还能删除 / 改值 / 重命名 —— 用户原话「看不出能干什么」。
	 * 现在入口摊开成下拉菜单，四个操作一眼可见，并同时指定 kind 让弹窗开在正确的一页。
	 */
	private batchProps(kind: "tag" | "property", mode: "add" | "delete" | "set" | "rename"): void {
		const files = this.selectedFiles();
		if (!files.length) {
			new Notice("未选中任何笔记");
			return;
		}
		openBulkPropsFor(this.plugin, files, mode, undefined, kind);
	}

	/** 打开「批量重命名」模态（只改标题文字，可撤销、自动更新双链）。 */
	private openBatchRename(): void {
		const files = this.selectedFiles();
		if (!files.length) {
			new Notice("未选中任何笔记");
			return;
		}
		new BatchRenameModal(this.plugin, files).open();
	}

	/**
	 * 批量合并（2026-10-23）：把选中的多篇**整篇内容**并入另一篇，原文件随后删除。
	 *
	 * 走既有引擎而不是自己拼字符串：`executeOutlineMove` 负责「把一段内容追加到目标
	 * 并写 合并自 / 移动至 痕迹」，删源文件这一步由本方法显式做（引擎只搬内容不删文件）。
	 * 合并前给汇总预览：篇数、每篇字数、目标文件路径，以及"原文件会被删除"的明确告知。
	 */
	private async batchMerge(): Promise<void> {
		const files = this.selectedFiles();
		if (!files.length) {
			new Notice("未选中任何笔记");
			return;
		}
		new FileSuggestModal(this.app, files[0].path, (target) =>
			void this.mergeFilesInto(files, target),
		).open();
	}

	private async mergeFilesInto(files: TFile[], target: TFile): Promise<void> {
		if (files.some((f) => f.path === target.path)) {
			new Notice("目标文件不能是待合并的笔记之一");
			return;
		}
		const countChars = (s: string): number => (s.match(/[^\s]/g) ?? []).length;
		const rows: string[] = [];
		let total = 0;
		for (const f of files.slice(0, 8)) {
			let n = 0;
			try {
				n = countChars(await this.app.vault.cachedRead(f));
			} catch (e) {
			  /* 读不到就按 0 展示，不阻塞 */
			  swallow('views/card-workspace-view:silent', e)
			}
			total += n;
			rows.push(`· ${f.path}（约 ${n} 字）`);
		}
		if (files.length > 8) rows.push(`…等 ${files.length} 篇`);
		const ok = await confirmAction(
			this.app,
			[
				`将把 ${files.length} 篇笔记的正文追加到「${target.path}」末尾（合计约 ${total} 字）：`,
				...rows,
				"",
				"目标会记录「合并自」痕迹；原文件在内容搬出后**会被删除**。",
			].join("\n"),
			{ title: "确认批量合并", confirmText: "合并", cancelText: "取消" },
		);
		if (!ok) return;
		let done = 0;
		const merged: TFile[] = [];
		for (const f of files) {
			try {
				const lines = (await this.app.vault.cachedRead(f)).split("\n");
				const range = {
					title: f.basename,
					start: 0,
					end: lines.length,
					text: lines.join("\n"),
				};
				const moved = await executeOutlineMove(this.plugin, f, lines, [range], target);
				if (!moved) continue;
				// 内容已搬空 → 删掉源文件（合并语义）；删除失败不影响已完成的合并
				await this.app.fileManager.trashFile(f);
				merged.push(f);
				done++;
			} catch (e) {
			  /* 计入未完成，继续处理其余文件 */
			  swallow('views/card-workspace-view:silent', e)
			}
		}
		new Notice(
			`已合并 ${done} / ${files.length} 篇到「${target.path}」${done < files.length ? "，有失败项" : ""}`,
		);
		// 路径变了/文件没了：选中集合按现存文件裁剪，再重建索引与视图
		this.pruneSelected();
		this.invalidateItems();
		this.render();
	}

	private async batchMove(): Promise<void> {
		const files = this.selectedFiles();
		if (!files.length) {
			new Notice("未选中任何笔记");
			return;
		}
		const dir = window.prompt(`把选中的 ${files.length} 篇移动到（库内相对路径，留空 = 库根）`, "");
		if (dir === null) return;
		const target = (dir ?? "").trim().replace(/^\/+|\/+$/g, "");
		// 目标避让：同名文件自动加序号（renameFile 到已存在路径会失败甚至覆盖）
		const taken = new Set<string>();
		const steps = files.map((f) => {
			const to = uniqueVaultPath(
				(p) => taken.has(p) || !!this.app.vault.getAbstractFileByPath(p),
				target,
				f.basename,
				".md",
			);
			taken.add(to);
			return { kind: "move" as const, from: f.path, to, isFile: true };
		});
		const renamed = steps.filter((s) => s.to !== `${target ? target + "/" : ""}${s.from.split("/").pop()}`).length;
		const lines = steps.slice(0, 8).map((s) => `${s.from} → ${s.to}`);
		if (steps.length > 8) lines.push(`…等 ${steps.length} 篇`);
		const ok = await confirmAction(
			this.app,
			[
				`将移动 ${steps.length} 篇到「${target || "库根"}」：`,
				...lines,
				renamed > 0 ? `\n其中 ${renamed} 篇因目标已存在同名文件而自动加了序号。` : "",
				"\n完成后可在命令面板用「撤销整理」一键还原。",
			]
				.filter(Boolean)
				.join("\n"),
			{ title: "确认批量移动", confirmText: "移动", cancelText: "取消" },
		);
		if (!ok) return;
		const plan: OrganizePlan = {
			steps,
			createFolders: target ? [target] : [],
			classifySkipped: [],
			numberingSkipped: [],
			badRules: [],
			stats: { moved: steps.length, renamed: 0, toCreate: target ? 1 : 0 },
		};
		try {
			// 走整理引擎：产出 OrganizeRecord，复用既有的「撤销整理」命令（不再是不可回退的裸循环）
			const rec = await applyOrganize(this.app, plan, `卡片工作台批量移动 ${steps.length} 篇`);
			this.plugin.lastOrganizeRecord = rec;
			new Notice(
				`已移动 ${rec.applied.length} 篇${rec.failed.length ? `，失败 ${rec.failed.length} 篇` : ""}（可用「撤销整理」还原）`,
			);
		} catch (e) {
			new Notice("批量移动失败：" + (e instanceof Error ? e.message : String(e)));
		}
		// 移动会改路径：selectedFrom 里存的旧 path 全部作废，整份重选比逐条修靠谱
		this.selected.clear();
		this.selectedFrom.clear();
		this.render();
	}

	private async batchDelete(): Promise<void> {
		const files = this.selectedFiles();
		if (!files.length) {
			new Notice("未选中任何笔记");
			return;
		}
		// 删除没有插件内撤销栈：确认框必须把**具体删哪些**列出来，而不是只报个数
		const lines = files.slice(0, 10).map((f) => `· ${f.path}`);
		if (files.length > 10) lines.push(`…等 ${files.length} 篇`);
		const ok = await confirmAction(
			this.app,
			`要删除选中的 ${files.length} 篇笔记吗？\n${lines.join("\n")}\n\n将使用「文件与链接」里的删除偏好设置。删除后只能靠系统回收站恢复，插件内没有撤销。`,
			{ title: "删除所选笔记", confirmText: "删除", cancelText: "取消" },
		);
		if (!ok) return;
		let done = 0;
		let fail = 0;
		for (const f of files) {
			try {
				await this.app.fileManager.trashFile(f);
				done++;
			} catch {
				fail++;
			}
		}
		new Notice(`已删除 ${done} 篇${fail ? `，失败 ${fail} 篇` : ""}`);
		this.selected.clear();
		this.selectedFrom.clear();
		this.render();
	}

	/** 批量操作条（工具栏第二行）。 */
	private renderBatchStrip(main: HTMLElement): void {
		const strip = main.createDiv({ cls: "vc-cw-batch-strip" });
		const mk = (label: string, icon: string, onClick: () => void, warn = false): void => {
			const b = strip.createEl("button", { cls: "vc-cw-bi" + (warn ? " is-warn" : "") });
			setIcon(b.createSpan({ cls: "vc-cw-bi-ico" }), icon);
			b.createSpan({ text: label });
			b.addEventListener("click", onClick);
		};
		// 下拉入口：一个按钮占位，点开把该分类下的操作全部摊开，
		// 解决「标签…／属性… 看不出能干什么」。
		const mkMenu = (
			label: string,
			icon: string,
			items: Array<{ t: string; i: string; run: () => void }>,
		): void => {
			const b = strip.createEl("button", { cls: "vc-cw-bi" });
			setIcon(b.createSpan({ cls: "vc-cw-bi-ico" }), icon);
			b.createSpan({ text: label });
			b.createSpan({ cls: "vc-cw-bi-caret" });
			b.setAttribute("aria-label", `${label}：批量操作`);
			b.addEventListener("click", (ev) => {
				const menu = new Menu();
				for (const it of items) {
					menu.addItem((mi) => mi.setTitle(it.t).setIcon(it.i).onClick(() => it.run()));
				}
				menu.showAtMouseEvent(ev);
			});
		};
		mk("全选", "check-square", () => this.selectAll());
		mk("清除", "x", () => this.clearSelection());
		// 标签 / 属性：摊开成下拉，四个操作一眼可见（原来两个按钮都只做「添加」）
		mkMenu("标签", "tag", [
			{ t: "添加标签", i: "plus", run: () => this.batchProps("tag", "add") },
			{ t: "删除标签", i: "minus", run: () => this.batchProps("tag", "delete") },
			{ t: "重命名标签", i: "pencil", run: () => this.batchProps("tag", "rename") },
		]);
		mkMenu("属性", "list", [
			{ t: "添加属性", i: "plus", run: () => this.batchProps("property", "add") },
			{ t: "删除属性（可按值匹配）", i: "minus", run: () => this.batchProps("property", "delete") },
			{ t: "修改属性值", i: "pencil", run: () => this.batchProps("property", "set") },
			{ t: "重命名属性", i: "pencil", run: () => this.batchProps("property", "rename") },
		]);
		mk("移动…", "folder-input", () => void this.batchMove());
		// 收纳（2026-10-23 工程债）：批量条直给项收敛到 7 个以内，
		// 新增/低频操作一律进「更多…」，防误触也防一行排不下。
		mkMenu("更多", "more-horizontal", [
			// 只改标题文字，走 applyOrganize → 双链更新 + 可撤销
			{ t: "重命名文件名…", i: "pencil-line", run: () => this.openBatchRename() },
			// 多篇整篇并入一篇，先汇总预览再执行
			{ t: "合并到一篇…", i: "combine", run: () => void this.batchMerge() },
			// 打开锚点/第一篇（默认点卡片就是打开，这是勾选后的快捷入口）
			{ t: "打开第一篇", i: "external-link", run: () => this.openSelectedFirst() },
		]);
		mk("删除", "trash-2", () => void this.batchDelete(), true);
		const right = strip.createDiv({ cls: "vc-cw-batch-right" });
		const count = right.createSpan({ cls: "vc-cw-batch-count" });
		count.appendText("已选 ");
		count.createSpan({ cls: "vc-cw-selcount", text: String(this.selected.size) });
		count.appendText(" 篇");
		const back = right.createEl("button", { cls: "vc-cw-bi" });
		setIcon(back.createSpan({ cls: "vc-cw-bi-ico" }), "list-checks");
		back.createSpan({ text: "返回已选" });
		back.addEventListener("click", () => this.enterOnlySelected());
	}

	/** 打开所选的第一篇（Shift 连选的锚点优先）；一篇都不选就提示。 */
	private openSelectedFirst(): void {
		const first = this.selectAnchor && this.selected.has(this.selectAnchor)
			? this.selectAnchor
			: this.selected.values().next().value;
		if (!first) {
			new Notice("还没有选中任何笔记");
			return;
		}
		void this.openCard(first);
	}

	// ── 收藏 ──

	private isFavorite(kind: string, value: string): boolean {
		return (this.plugin.settings.cwFavorites ?? []).some((f) => f.kind === kind && f.value === value);
	}

	private async addFavorite(kind: string, value: string): Promise<void> {
		const list = (this.plugin.settings.cwFavorites ??= []);
		if (list.some((f) => f.kind === kind && f.value === value)) return;
		list.push({ kind, value });
		await this.plugin.saveSettings();
		this.render();
		new Notice("已收藏");
	}

	private async removeFavorite(kind: string, value: string): Promise<void> {
		this.plugin.settings.cwFavorites = (this.plugin.settings.cwFavorites ?? []).filter(
			(f) => !(f.kind === kind && f.value === value),
		);
		await this.plugin.saveSettings();
		this.render();
	}

	private renderFavoritesSection(parent: HTMLElement): void {
		const favs = this.plugin.settings.cwFavorites ?? [];
		const sec = parent.createDiv({ cls: "vc-cw-nav-section" });
		const head = sec.createDiv({ cls: "vc-cw-nav-row is-section" });
		setIcon(
			head.createSpan({ cls: "vc-cw-nav-chev" }),
			this.collapsed.has("fav") ? "chevron-right" : "chevron-down",
		);
		this.navIco(head, "star");
		head.createSpan({ cls: "vc-cw-nav-label", text: "收藏" });
		this.addSectionJump(head, "fav");
		head.addEventListener("click", () => this.toggleCollapse("fav"));
		if (this.collapsed.has("fav")) return;
		const list = sec.createDiv({ cls: "vc-cw-nav-tree" });
		if (!favs.length) {
			list.createDiv({ cls: "vc-cw-nav-empty", text: "还没有收藏 —— 右键任意条目即可收藏" });
			return;
		}
		for (const f of favs) {
			const row = list.createDiv({ cls: "vc-cw-nav-row" });
			row.style.paddingInlineStart = "22px";
			setIcon(
				row.createSpan({ cls: "vc-cw-nav-ico" }),
				f.kind === "folder" ? "folder" : f.kind === "tag" ? "tag" : f.kind === "property" ? "table-properties" : "activity",
			);
			row.createSpan({
				cls: "vc-cw-nav-label",
				text: this.sourceLabel({ kind: f.kind as SourceKind, value: f.value }),
			});
			if (this.source.kind === f.kind && (this.source.value ?? "") === f.value && !this.onlySelected) {
				row.addClass("is-active");
			}
			row.addEventListener("click", () =>
				this.pick({ kind: f.kind as SourceKind, value: f.value, includeSubs: true }),
			);
			row.addEventListener("contextmenu", (ev) => {
				ev.preventDefault();
				const m = new Menu();
				m.addItem((i) =>
					i
						.setTitle("取消收藏")
						.setIcon("star-off")
						.onClick(() => void this.removeFavorite(f.kind, f.value)),
				);
				m.showAtMouseEvent(ev);
			});
		}
	}

	// ── 卡片盒 ──

	private activeBox(): CardBoxSettings | null {
		if (!this.activeBoxId) return null;
		return (this.plugin.settings.cwBoxes ?? []).find((b) => b.id === this.activeBoxId) ?? null;
	}

	private applyBox(b: CardBoxSettings): void {
		this.source = b.source as CardSource;
		this.sortField = b.sortField as SortField;
		this.sortDir = b.sortDir as SortDir;
		this.groupDim = b.groupDim as GroupDim;
		this.activeBoxId = b.id;
		// 范围互斥清理（2026-10-14 P0）：原先漏了 pluginLinkKind，导致在联动范围下
		// 点卡片盒——盒子行高亮了，卡片流却还是星标块清单。
		this.pluginLinkKind = null;
		this.onlySelected = false;
		this.linkMode = null;
		this.refactorFile = null;
		this.focusPath = null;
		this.pendingScrollPath = null;
		this.searchMatched = null;
		this.searchScanToken++;
		if (Platform.isMobile) this.mobileDetail = true;
		this.render();
	}

	/** 卡片盒异步动作的统一收口：任何失败都变 Notice，不再产生 unhandled rejection。 */
	private runBoxAction(action: () => Promise<void>, what: string): void {
		void action().catch((e: unknown) => {
			const msg = e instanceof Error ? e.message : String(e ?? "未知错误");
			console.error(`[card-workspace] ${what} 失败`, e);
			new Notice(`❌ ${what}失败：${msg}`);
		});
	}

	private async saveCurrentAsBox(): Promise<void> {
		const name = window.prompt("卡片盒名称", this.sourceLabel(this.source));
		if (!name) return;
		const boxes = (this.plugin.settings.cwBoxes ??= []);
		boxes.push({
			id: `box-${Date.now().toString(36)}`,
			name,
			source: { kind: this.source.kind, value: this.source.value, includeSubs: this.source.includeSubs },
			sortField: this.sortField,
			sortDir: this.sortDir,
			groupDim: this.groupDim,
			added: [],
			removed: [],
		});
		await this.plugin.saveSettings();
		this.render();
		new Notice(`已创建卡片盒「${name}」`);
	}

	private async updateBoxFromCurrent(b: CardBoxSettings): Promise<void> {
		b.source = { kind: this.source.kind, value: this.source.value, includeSubs: this.source.includeSubs };
		b.sortField = this.sortField;
		b.sortDir = this.sortDir;
		b.groupDim = this.groupDim;
		await this.plugin.saveSettings();
		new Notice(`已用当前视图更新「${b.name}」`);
		this.render();
	}

	private async renameBox(b: CardBoxSettings): Promise<void> {
		const name = window.prompt("卡片盒名称", b.name);
		if (!name || name === b.name) return;
		b.name = name;
		await this.plugin.saveSettings();
		this.render();
	}

	private async deleteBox(b: CardBoxSettings): Promise<void> {
		const ok = await confirmAction(this.app, `删除卡片盒「${b.name}」？你的笔记不受影响。`, {
			title: "删除卡片盒",
			confirmText: "删除",
			cancelText: "取消",
		});
		if (!ok) return;
		this.plugin.settings.cwBoxes = (this.plugin.settings.cwBoxes ?? []).filter((x) => x.id !== b.id);
		if (this.activeBoxId === b.id) this.activeBoxId = null;
		await this.plugin.saveSettings();
		this.render();
	}

	private async boxAdd(b: CardBoxSettings, path: string): Promise<void> {
		if (!b.added.includes(path)) b.added.push(path);
		b.removed = b.removed.filter((p) => p !== path);
		await this.plugin.saveSettings();
		new Notice(`已加入「${b.name}」`);
		if (this.activeBoxId === b.id) this.render();
	}

	private async boxRemove(b: CardBoxSettings, path: string): Promise<void> {
		b.added = b.added.filter((p) => p !== path);
		if (!b.removed.includes(path)) b.removed.push(path);
		await this.plugin.saveSettings();
		this.render();
	}

	private async boxRestoreRemoved(b: CardBoxSettings): Promise<void> {
		b.removed = [];
		await this.plugin.saveSettings();
		this.render();
		new Notice(`已恢复「${b.name}」被移出的笔记`);
	}

	private renderBoxesSection(parent: HTMLElement): void {
		const boxes = this.plugin.settings.cwBoxes ?? [];
		const sec = parent.createDiv({ cls: "vc-cw-nav-section" });
		const head = sec.createDiv({ cls: "vc-cw-nav-row is-section" });
		setIcon(
			head.createSpan({ cls: "vc-cw-nav-chev" }),
			this.collapsed.has("box") ? "chevron-right" : "chevron-down",
		);
		this.navIco(head, "package");
		head.createSpan({ cls: "vc-cw-nav-label", text: "卡片盒" });
		const add = head.createSpan({ cls: "vc-cw-nav-add" });
		setIcon(add, "plus");
		add.title = "把当前视图存为卡片盒";
		add.addEventListener("click", (ev) => {
			ev.stopPropagation();
			this.runBoxAction(() => this.saveCurrentAsBox(), "新建卡片盒");
		});
		head.addEventListener("click", () => this.toggleCollapse("box"));
		if (this.collapsed.has("box")) return;
		const list = sec.createDiv({ cls: "vc-cw-nav-tree" });
		if (!boxes.length) {
			list.createDiv({ cls: "vc-cw-nav-empty", text: "还没有卡片盒 —— 点分区右侧 + 新建" });
			return;
		}
		for (const b of boxes) {
			const row = list.createDiv({ cls: "vc-cw-nav-row" });
			row.style.paddingInlineStart = "22px";
			setIcon(row.createSpan({ cls: "vc-cw-nav-ico" }), "package");
			row.createSpan({ cls: "vc-cw-nav-label", text: b.name });
			if (this.activeBoxId === b.id) row.addClass("is-active");
			row.addEventListener("click", () => this.applyBox(b));
			row.addEventListener("contextmenu", (ev) => {
				ev.preventDefault();
				const m = new Menu();
				m.addItem((i) =>
					i
						.setTitle("用当前视图更新此盒")
						.setIcon("refresh-cw")
						.onClick(() => this.runBoxAction(() => this.updateBoxFromCurrent(b), "更新卡片盒")),
				);
				m.addItem((i) => i.setTitle("重命名…").setIcon("pencil").onClick(() => this.runBoxAction(() => this.renameBox(b), "重命名卡片盒")));
				if (b.removed.length) {
					m.addItem((i) =>
						i
							.setTitle(`恢复已移出的 ${b.removed.length} 篇`)
							.setIcon("undo-2")
							.onClick(() => this.runBoxAction(() => this.boxRestoreRemoved(b), "恢复卡片盒笔记")),
					);
				}
				m.addSeparator();
				m.addItem((i) =>
					i
						.setTitle("删除卡片盒")
						.setIcon("trash-2")
						.setWarning(true)
						.onClick(() => this.runBoxAction(() => this.deleteBox(b), "删除卡片盒")),
				);
				m.showAtMouseEvent(ev);
			});
		}
	}

	// ── 重构模式（笔记重构 · 大纲视图 内嵌） ──

	private openRefactor(file: TFile): void {
		// 换目标文件：旧面板的选区对新文件无意义，直接销毁重建
		if (this.refactorFile && this.refactorFile.path !== file.path) this.destroyRefactor();
		this.refactorFile = file;
		if (Platform.isMobile) this.mobileDetail = true;
		this.render();
	}

	private closeRefactor(): void {
		this.refactorFile = null;
		this.destroyRefactor();
	}

	private destroyRefactor(): void {
		this.refactorPanel?.destroy();
		this.refactorPanel = null;
		this.refactorHost = null;
	}

	/**
	 * 重构（拆分 / 移动）成功后的收尾：**立刻**让路径索引与双链缓存失效并同步重画，
	 * 不等 vault 事件冒泡 —— 否则卡片仍指向旧路径，得再点一次「刷新」。
	 */
	private afterRefactorDone(): void {
		this.closeRefactor();
		new Notice("重构完成");
		// 双链缓存立即失效：重构会新建/移动文件，旧缓存指向已不存在的路径
		this.linkCacheKey = null;
		this.linkCacheOut = [];
		this.linkCacheBack = [];
		// 拆分/移动会产生新路径、废掉旧路径：剪掉已消失的已选项，防止计数虚高
		this.pruneSelected();
		this.render();
	}

	private renderRefactor(main: HTMLElement, mobile: boolean): void {
		const bar = main.createDiv({ cls: "vc-cw-toolbar" });
		const back = bar.createEl("button", { cls: "vc-cw-back" });
		setIcon(back.createSpan({ cls: "vc-cw-back-ico" }), "chevron-left");
		back.createSpan({ text: mobile ? "导航" : "返回卡片" });
		back.addEventListener("click", () => {
			this.closeRefactor();
			if (mobile) this.mobileDetail = false;
			this.render();
		});
		bar.createSpan({ cls: "vc-cw-scope", text: `重构 · ${this.refactorFile?.basename ?? ""}` });
		bar.createSpan({ cls: "vc-cw-count", text: "本视图内重构（无需开弹窗）" });

		const file = this.refactorFile!;
		const host = this.refactorHost;
		if (!host) {
			// 首次进入：建 host + 面板
			const fresh = main.createDiv({ cls: "vc-ref-outline-host" });
			this.refactorHost = fresh;
			this.refactorPanel = new RefactorOutlinePanel(this.plugin, file, fresh, {
				showHeader: false,
				onDone: () => this.afterRefactorDone(),
			});
			void this.refactorPanel.mount();
			return;
		}
		// 复用：host 上次被 root.empty() 脱离文档，这里重新挂回新的 main（内部 DOM 保留 → 状态不丢）
		main.appendChild(host);
	}

	// ── 双链 ──

	/** 当前范围标题（工具条 / 二级页）。⚠️ 分支顺序与 rangeItems() 一致，别单独改一边。 */
	private scopeLabel(): string {
		if (this.onlySelected) return "已选笔记";
		if (this.pluginLinkKind) return PLUGIN_LINK_LABEL[this.pluginLinkKind];
		if (this.linkMode) {
			const f = this.app.workspace.getActiveFile();
			return `${this.linkMode === "out" ? "出链" : "反链"}${f ? ` · ${f.basename}` : ""}`;
		}
		return this.sourceLabel(this.source);
	}

	/** 反向索引缓存（按当前文件路径；切文件才重算）。 */
	private ensureLinkCache(path: string): void {
		if (this.linkCacheKey === path) return;
		this.linkCacheKey = path;
		const rl = this.app.metadataCache.resolvedLinks;
		this.linkCacheOut = Object.keys(rl[path] ?? {});
		const back: string[] = [];
		for (const src of Object.keys(rl)) {
			if (src !== path && path in rl[src]) back.push(src);
		}
		this.linkCacheBack = back;
	}

	private applyLinks(file: TFile, mode: "out" | "back"): void {
		this.ensureLinkCache(file.path);
		this.linkPaths = new Set(mode === "out" ? this.linkCacheOut : this.linkCacheBack);
		this.linkMode = mode;
		this.pluginLinkKind = null; // 与三插件联动互斥
		this.onlySelected = false;
		// 2026-10-14 P0：原先没清 activeBoxId —— 在某个卡片盒范围下点双链，
		// 盒子的 added/removed 会继续篡改双链结果（列表凭空多几篇/少几篇）。
		this.activeBoxId = null;
		this.refactorFile = null;
		this.focusPath = null;
		this.pendingScrollPath = null;
		this.searchMatched = null;
		this.searchScanToken++;
		if (Platform.isMobile) this.mobileDetail = true;
		this.render();
	}

	/**
	 * 「三插件联动」分区：星标高亮块 / 收藏大纲 / 阅读路标。
	 * 数据**只读**自另外两个插件的文件（见 core/plugin-links.ts），首次点某行时才加载，
	 * 之后缓存（ vault 事件不清它——跨插件文件变了我们也没有事件，重启视图即刷新）。
	 */
	private renderPluginLinksSection(parent: HTMLElement): void {
		const sec = parent.createDiv({ cls: "vc-cw-nav-section" });
		const head = sec.createDiv({ cls: "vc-cw-nav-row is-section" });
		const chev = head.createSpan({ cls: "vc-cw-nav-chev" });
		setIcon(chev, this.collapsed.has("plugin-links") ? "chevron-right" : "chevron-down");
		const ico = this.navIco(head, "plug");
		head.createSpan({ cls: "vc-cw-nav-label", text: "三插件联动" });
		head.addEventListener("click", () => this.toggleCollapse("plugin-links"));
		if (this.collapsed.has("plugin-links")) return;
		const list = sec.createDiv({ cls: "vc-cw-nav-tree" });
		const rows: Array<{ kind: PluginLinkKind; icon: string; tip: string; pluginId?: string }> = [
			{ kind: "star", icon: "star", tip: "高亮块插件 · dynamic-data.json 里 isStar 的块", pluginId: HIGHLIGHT_PLUGIN_ID },
			{ kind: "bookmark", icon: "bookmark", tip: "大纲插件 · heading-bookmarks.json 收藏树", pluginId: OUTLINE_PLUGIN_ID },
			{ kind: "waypoint", icon: "milestone", tip: "大纲插件 · 正文里的 🧭 路标行", pluginId: OUTLINE_PLUGIN_ID },
		];
		for (const r of rows) {
			const row = list.createDiv({ cls: "vc-cw-nav-row" });
			row.style.paddingInlineStart = "22px";
			setIcon(row.createSpan({ cls: "vc-cw-nav-ico" }), r.icon);
			const label = row.createSpan({ cls: "vc-cw-nav-label", text: PLUGIN_LINK_LABEL[r.kind] });
			label.setAttribute("aria-label", r.tip);
			const count = row.createSpan({ cls: "vc-cw-nav-count" });
			const cached = this.pluginLinkCache.get(r.kind);
			// VC-R7：对方插件未安装时给「去安装」引导，不显示「点我加载」误导。
			const installed = !r.pluginId || isPluginEnabled(this.app, r.pluginId);
			count.setText(!installed ? "去安装" : cached ? String(cached.length) : this.pluginLinkLoading === r.kind ? "…" : "点我加载");
			if (!installed) count.addClass("is-unavailable");
			if (this.pluginLinkKind === r.kind) row.addClass("is-active");
			row.addEventListener("click", () => {
				if (!installed) {
					void (this.app as any).setting?.openTabById?.("community-plugins");
					return;
				}
				void this.applyPluginLink(r.kind);
			});
		}
	}

	/** 点某一行：首次点击先加载（只读对方插件数据），再切范围。 */
	private async applyPluginLink(kind: PluginLinkKind): Promise<void> {
		// 代际保护（2026-10-14 P1）：连点两个来源时，后完成的请求可能覆盖先点的，
		// 甚至把用户的最终选择顶掉。每个 await 之后校验代际，过期就当没发生过。
		const token = ++this.linkLoadToken;
		const stale = (): boolean => token !== this.linkLoadToken || this.closed;
		if (!this.pluginLinkCache.has(kind)) {
			// **迟到的加载态**：原来先渲染一次"加载中"、加载完再渲染一次，首点必闪两下。
			// 200ms 内能拿到结果就只渲染最终结果；真慢了才显示加载态（用户已经在等，不叫闪）。
			const loadTimer = window.setTimeout(() => {
				if (stale()) return;
				this.pluginLinkLoading = kind;
				this.render();
			}, 200);
			try {
				const items = await this.loadPluginLinkItems(kind);
				window.clearTimeout(loadTimer);
				if (stale()) return;
				this.pluginLinkCache.set(kind, items);
			} catch (e) {
				window.clearTimeout(loadTimer);
				if (stale()) return;
				new Notice(`加载${PLUGIN_LINK_LABEL[kind]}失败：${e instanceof Error ? e.message : String(e)}`);
				this.pluginLinkLoading = null;
				this.render();
				return;
			}
			if (stale()) return;
			this.pluginLinkLoading = null;
		}
		this.pluginLinkKind = kind;
		// 换到联动范围就退出双链/已选/卡片盒（与 pick 对称）
		this.linkMode = null;
		this.onlySelected = false;
		this.activeBoxId = null;
		this.refactorFile = null;
		// 2026-10-14 P2：focusPath 也要清——否则新范围里同 path 的卡片会被打上
		// 「定位高亮」，用户以为跳到了上一篇。
		this.focusPath = null;
		this.pendingScrollPath = null;
		this.searchMatched = null;
		this.searchScanToken++;
		this.source = { kind: "all" };
		if (Platform.isMobile) this.mobileDetail = true;
		this.render();
		if (this.pluginLinkCache.get(kind)?.length === 0) {
			new Notice(`${PLUGIN_LINK_LABEL[kind]}：没有条目`);
		}
	}

	/** 按来源取数（只读）。waypoint 走 mtime 增量缓存：只有变过的文件才读正文。 */
	private async loadPluginLinkItems(kind: PluginLinkKind, notify = true): Promise<CardItem[]> {
		const app = this.plugin.app;
		const adapter = app.vault.adapter;
		const configDir = app.vault.configDir || ".obsidian";
		const manifests = (
			app as unknown as { plugins?: { manifests?: Record<string, { dir?: string }> } }
		).plugins?.manifests;
		let items: PluginLinkItem[];
		if (kind === "star") {
			items = await loadStarBlocks(adapter, configDir, manifests);
		} else if (kind === "bookmark") {
			items = await loadHeadingBookmarks(adapter, configDir, manifests);
		} else {
			if (notify && !this.waypointCache) {
				new Notice("阅读路标：首次扫描全库正文（之后增量，秒出）…");
			}
			const r = await loadWaypointsCached(
				app.vault.getMarkdownFiles().map((f) => ({ path: f.path, mtime: f.stat.mtime })),
				async (path) => {
					const f = app.vault.getAbstractFileByPath(path);
					if (!(f instanceof TFile)) return null;
					try {
						return await app.vault.cachedRead(f);
					} catch {
						return null;
					}
				},
				this.waypointCache,
			);
			this.waypointCache = r.cache;
			void saveWaypointCache(adapter as never, r.cache); // 落盘：重启后也增量
			items = r.items;
		}
		return items.map(toLinkCardItem);
	}

	/**
	 * **后台预热**三个联动源（打开工作台后静默加载，点开行就是秒出）。
	 * 用户 2026-10-14（第二轮）：「打开就预热，像死机」。
	 * 三源里**星标要读 block-store 全部分片（大库几百个）、路标要读全库正文**，
	 * 开视图即跑必然卡首屏（移动端更明显）。故：
	 *  ① **延后 2.5s** 再开始（首屏先渲染完）；
	 *  ② 三个源**串行**、每源之间让出主线程一拍；源内部也已分批让位；
	 *  ③ 视图关闭 / 设置关掉预热 → 立刻取消，不再继续读盘；
	 *  ④ 全程 try/catch：单个源失败不影响其它，用户点开那一行时会再试一次。
	 */
	private preheatPluginLinks(): void {
		if (this.plugin.settings.cwPreheatLinks === false) return;
		if (this.linkPreheatBusy || this.preheatTimer !== null) return;
		this.preheatTimer = window.setTimeout(() => {
			this.preheatTimer = null;
			void this.runPreheat();
		}, 2500);
	}

	/** 取消预热（视图关闭时调用；已开始的加载循环下一步会自行退出）。 */
	private cancelPreheat(): void {
		this.preheatCancelled = true;
		if (this.preheatTimer !== null) {
			window.clearTimeout(this.preheatTimer);
			this.preheatTimer = null;
		}
	}

	private async runPreheat(): Promise<void> {
		this.linkPreheatBusy = true;
		try {
			if (this.preheatCancelled) return;
			if (!this.waypointCache) {
				this.waypointCache = await loadWaypointCache(this.app.vault.adapter as never);
			}
			for (const kind of ["star", "bookmark", "waypoint"] as const) {
				if (this.preheatCancelled) return;
				if (this.pluginLinkCache.has(kind)) continue;
				try {
					this.pluginLinkCache.set(kind, await this.loadPluginLinkItems(kind, false));
				} catch (e) {
				  /* 单个源失败不影响其它，点开时再试 */
				  swallow('views/card-workspace-view:silent', e)
				}
				// 源与源之间让位：三个源加起来可能要几秒，不能一条道跑完
				await new Promise<void>((r) => setTimeout(r, 0));
			}
			if (this.preheatCancelled) return;
			// 预热完成：用户若正看着联动分区（计数从「点我加载」变数字），顺手刷新一次
			if (!this.collapsed.has("plugin-links")) this.render();
		} finally {
			this.linkPreheatBusy = false;
		}
	}

	private renderLinksSection(parent: HTMLElement): void {
		const sec = parent.createDiv({ cls: "vc-cw-nav-section" });
		const head = sec.createDiv({ cls: "vc-cw-nav-row is-section" });
		setIcon(
			head.createSpan({ cls: "vc-cw-nav-chev" }),
			this.collapsed.has("links") ? "chevron-right" : "chevron-down",
		);
		this.navIco(head, "link");
		head.createSpan({ cls: "vc-cw-nav-label", text: "双链" });
		this.addSectionJump(head, "links");
		head.addEventListener("click", () => this.toggleCollapse("links"));
		if (this.collapsed.has("links")) return;
		const list = sec.createDiv({ cls: "vc-cw-nav-tree" });
		const active = this.app.workspace.getActiveFile();
		if (!active) {
			list.createDiv({ cls: "vc-cw-nav-empty", text: "请先打开一篇笔记" });
			return;
		}
		this.ensureLinkCache(active.path);
		const mk = (label: string, icon: string, mode: "out" | "back", count: number): void => {
			const row = list.createDiv({ cls: "vc-cw-nav-row" });
			row.style.paddingInlineStart = "22px";
			setIcon(row.createSpan({ cls: "vc-cw-nav-ico" }), icon);
			row.createSpan({ cls: "vc-cw-nav-label", text: label });
			row.createSpan({ cls: "vc-cw-nav-count", text: String(count) });
			if (this.linkMode === mode) row.addClass("is-active");
			row.addEventListener("click", () => this.applyLinks(active, mode));
		};
		mk("出链", "arrow-up-right", "out", this.linkCacheOut.length);
		mk("反链", "arrow-down-left", "back", this.linkCacheBack.length);
	}

	// ── 导航树构建 ──

	private folderTree(): NavNode[] {
		if (this.folderTreeCache?.items === this.items) return this.folderTreeCache.tree;
		// 建树逻辑在 core/card-nav（空白节点过滤、父节点先于子节点等规则带单测）
		const roots = buildFolderTree(this.items);
		this.folderTreeCache = { items: this.items, tree: roots };
		return roots;
	}

	/** 标签子树篇数（父 = 自身 + 子孙，同一篇只算一次）。 */
	private tagCounts(): Map<string, number> {
		if (this.tagCountsCache?.items === this.items) return this.tagCountsCache.map;
		const map = tagSubtreeCounts(this.items);
		this.tagCountsCache = { items: this.items, map };
		return map;
	}

	private tagTree(): NavNode[] {
		if (this.tagTreeCache?.items === this.items) return this.tagTreeCache.tree;
		const roots = buildTagTree(this.items);
		this.tagTreeCache = { items: this.items, tree: roots };
		return roots;
	}
}

/**
 * 已选条目的来源记录（"在哪选的"）。
 * `top` 只上溯一级（文件夹取第一段 / 标签取第一段 / 其它取范围名），
 * 用于卡片徽标与已选分组；`kind`+`value` 是完整来源，用于在来源树上精确定位节点。
 */
interface SelSource {
	kind: SourceKind;
	value: string;
	top: string;
}

/** 文件夹聚合结果（递归含子树）。由 folderAgg() 一次遍历产出。 */
interface FolderAgg {
	/** 总文件数（含子树） */
	files: number;
	/** 已读文件数（read===true） */
	read: number;
	/** 子树总字数 */
	words: number;
	/** 子树内「未完成笔记」数（incompletePct>=0） */
	incomplete: number;
	/** 子树内最近修改时间（ms），0 = 无 */
	date: number;
	/** 直接子文件夹数（不含子孙；与文件浏览器增强同口径） */
	subfolders: number;
}

interface RenderEntry {
	group?: string;
	groupCount?: number;
	item?: CardItem;
}

/** 每次追加的卡片条数（含组头）。大库只先画前几屏，滚动到底再续。 */
const BATCH = 60;

/** 搜索命中评分：标题 ×3 + 正文（N5 相关性排序用）。 */
function scoreOf(hit: { titleHits: number; bodyHits: number } | undefined): number {
	if (!hit) return 0;
	return hit.titleHits * 3 + hit.bodyHits;
}

/** 首个命中词在正文中的位置（用于 N4 片段直达定位光标行）。 */
function firstHitPos(body: string, terms: string[]): number {
	let best = -1;
	for (const t of terms) {
		if (!t) continue;
		const i = body.indexOf(t);
		if (i >= 0 && (best < 0 || i < best)) best = i;
	}
	return best;
}

/** ContentCache → 落盘缓存结构（[mtime, content]）。 */
function cacheToRecord(cache: ContentCache): Record<string, [number, string]> {
	const out: Record<string, [number, string]> = {};
	for (const e of cache.entries()) out[e.path] = [e.mtime, e.content];
	return out;
}

/** 把"分组后的卡片"摊平成渲染序列（组头 + 卡片），便于分片追加。 */
function buildRenderList(
	items: CardItem[],
	dim: GroupDim,
	sourceOf?: (it: CardItem) => string,
): RenderEntry[] {
	const out: RenderEntry[] = [];
	for (const g of groupCards(items, dim, sourceOf)) {
		if (dim !== "none") out.push({ group: g.key, groupCount: g.items.length });
		for (const it of g.items) out.push({ item: it });
	}
	return out;
}

/** 取正文的规范化摘要：去 frontmatter、跳空行/标题/装饰行、压平为单行，最多 maxLines 段。 */
function extractExcerpt(content: string, maxLines: number): string {
	let body = content;
	if (body.startsWith("---")) {
		const end = body.indexOf("\n---", 3);
		if (end >= 0) {
			const nl = body.indexOf("\n", end + 1);
			body = nl >= 0 ? body.slice(nl + 1) : "";
		}
	}
	const lines: string[] = [];
	for (const raw of body.split(/\r?\n/)) {
		const t = raw.trim();
		if (!t) continue;
		if (/^#{1,6}\s/.test(t)) continue; // 跳过标题
		if (/^[-*_]{3,}$/.test(t)) continue; // 跳过分隔线
		lines.push(
			t
				.replace(/[*_`~]/g, "")
				.replace(/^[>#\-\s]+/, "")
				.trim(),
		);
		if (lines.length >= maxLines) break;
	}
	return lines.join(" ").slice(0, 300);
}

/**
 * 三插件联动条目 → 卡片条目。
 * 普通字段填中性值（0 / 空 / 未读）——它们不参与本插件的统计口径，
 * 排序时 mtime 全 0，由 sortCards 的 path 兜底保持稳定。
 */
function toLinkCardItem(it: PluginLinkItem): CardItem {
	const slash = it.path.lastIndexOf("/");
	return {
		path: it.path,
		title: it.title,
		folder: normFolderPath(slash > 0 ? it.path.slice(0, slash) : ""),
		mtime: 0,
		ctime: 0,
		words: 0,
		readingStatus: "未读",
		read: false,
		startDate: "",
		planDate: "",
		overdue: false,
		incompletePct: -1,
		taskTotal: 0,
		taskOpen: 0,
		tags: [],
		refs: 0,
		props: {},
		usageCount: 0,
		usageLast: 0,
		usageToday: 0,
		line: it.line,
		excerpt: it.excerpt,
		linkKind: it.kind,
	};
}

const USAGE_ITEMS: Array<{ value: string; label: string }> = [
	{ value: "today", label: "今日读过" },
	{ value: "recent", label: "近 7 天读过" },
	{ value: "created-week", label: "近 7 天新建" },
	{ value: "frequent", label: "常返" },
	{ value: "idle", label: "久未打开" },
];
const USAGE_LABEL: Record<string, string> = {
	today: "今日读过",
	recent: "近 7 天读过",
	"created-week": "近 7 天新建",
	frequent: "常返",
	idle: "久未打开",
	any: "有打开记录",
};
const SORT_ITEMS: Array<{ value: string; label: string }> = [
	{ value: "mtime", label: "最近编辑" },
	{ value: "ctime", label: "创建时间" },
	{ value: "name", label: "文件名" },
	{ value: "refs", label: "引用次数" },
	{ value: "usage", label: "打开次数" },
];
const GROUP_ITEMS: Array<{ value: string; label: string }> = [
	{ value: "none", label: "不分组" },
	{ value: "folder", label: "文件夹" },
	{ value: "tag", label: "标签" },
	{ value: "read", label: "已读" },
	{ value: "incomplete", label: "未完成" },
	{ value: "task", label: "任务状态" },
	// 2026-11-05 用户要求：按体量（3千/1万/2万/5万/10万）与按创建日期（近一月）
	{ value: "words", label: "字数档" },
	{ value: "ctime", label: "创建日期" },
];

/** 时间戳显示：当日给 HH:mm，其余给日期（用户 2026-10-12 确认）。 */
function timeLabel(ts: number): string {	if (!ts) return "";
	const d = new Date(ts);
	const now = new Date();
	const sameDay =
		d.getFullYear() === now.getFullYear() &&
		d.getMonth() === now.getMonth() &&
		d.getDate() === now.getDate();
	const p = (n: number) => String(n).padStart(2, "0");
	if (sameDay) return `${p(d.getHours())}:${p(d.getMinutes())}`;
	if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
	return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}
