// 高级搜索**视图**（2026-09-21 重写：信息架构 + 键盘优先 + 收藏）
// ------------------------------------------------------------------
// 载体：独立视图（新标签页）。模态里点开结果后模态会关闭、搜索上下文丢失（用户实测）。
//
// 交互设计要点（本轮重构）：
//   · **键盘优先**：↑/↓ 选择结果、Enter 打开、Esc 回到搜索框；输入框 ↓ 直接进入结果列表。
//   · **渐进式复杂度**：默认「关键词 + 常用筛选预设」即可用；自定义条件与收藏放在次级面板。
//   · **真实反馈**：搜索含义常驻（回答"我写的 = 引擎理解的"）；状态行给命中数与耗时。
//   · **只筛不搜**：无关键词但有筛选条件时，按条件列出笔记（结构化浏览，不止"找关键词"）。
//   · **收藏双入口**（报告 Q6）：收藏搜索式（沉淀检索习惯）+ 星标单条结果（沉淀内容偏好）。
//
// 方案依据：基准实测 `src/__tests__/search-scan-bench.test.ts`（扫描 ≈1GB/s，不建索引）。
//   真正瓶颈是"把正文读进内存" → 落盘内容缓存 + 模块级 LRU（见 warmUp / fillMissing）。

import { EditorPosition, ItemView, MarkdownView, Notice, TFile, WorkspaceLeaf } from "obsidian";
import { iconBtn, ICON_EXPAND_ALL, ICON_COLLAPSE_ALL } from "../ui/icon-button";
import type VaultChangelog from "../main";
import {
	ContentCache,
	countHits,
	findSnippets,
	highlightHtml,
	splitTerms,
	toBlocks,
	toSections,
	type MatchMode,
} from "../core/search-scan";
import { scoreDoc } from "../core/search-score";
import { createRankCorpus, observeDoc, bm25Score, type RankCorpus } from "../core/search-rank";
import { groupDuplicateMatches, dupHashOf } from "../core/search-dup";
import {
	collectLeaves,
	evaluateExprAgainstText,
	evaluateLevel,
	group,
	isEmptyLevel,
	item,
	leaf,
	type ExprConnector,
	type ExprLeaf,
	type ExprLevel,
} from "../core/search-expr";
import { applyBookshelfScope } from "../core/bookshelf-scope";
import { parseQueryTokens, syncRowsWithQuery } from "../core/query-sync";
import { relocateInContent, findHeadingLine } from "../core/match-relocate";
import { confirmAction } from "../ui/confirm";
import {
	computeWeight,
	hasFeedback,
	isQueryScoped,
	queryFingerprint,
	removeFeedback,
	upsertFeedback,
	VERDICT_LABEL,
	VERDICT_ORDER,
	feedbackStats,
	type FeedbackStats,
	type SearchFeedback,
	type SearchFeedbackVerdict,
} from "../core/search-feedback";
import {
	clearSearchCache,
	loadSearchCache,
	saveSearchCache,
} from "../core/search-cache-store";
import {
	buildDocMeta,
	collectPropKeys,
	describeChip,
	FILTER_KIND_LABEL,
	passesFilters,
	type FilterChip,
	type FilterKind,
} from "../core/search-filter";
import { PromptModal } from "../ui/prompt-modal";
import { CrossFileDupDeleteModal } from "../ui/cross-file-dup-delete-modal";
import { FolderInputSuggest } from "../ui/folder-suggest";
import { TagInputSuggest } from "../ui/tag-suggest";
import { longPress } from "../ui/long-press";
import { hideSearchReturn, refreshSearchReturn, showSearchReturn } from "../ui/search-return";
import { HISTORY_MAX, type CopyFormat, type CopyScope, type SavedSearch } from "../settings";
import { buildEmptyState } from "../ui/empty-state";
import { swallow } from '../core/swallow'

export const AI_SEARCH_VIEW_TYPE = "vault-changelog-ai-search";

/** 作用域：条件必须落在同一范围内（"any" 已废弃，等价于全文）。 */
const MODES: Array<{ id: MatchMode; label: string; title: string }> = [
	{ id: "all", label: "全文", title: "条件可出现在任意位置（默认）" },
	{ id: "line", label: "同行", title: "全部条件必须落在同一行" },
	{ id: "block", label: "同段", title: "全部条件必须落在同一段落" },
	{ id: "section", label: "章节", title: "全部条件必须落在同一章节（标题小节内）" },
];

/** 常用筛选预设：一键加/去 chip，避免用户被"自定义取值"挡在门外。 */
interface Preset {
	label: string;
	kind: FilterKind;
	value: string;
	title: string;
}
/** 相对日期预设（随当天计算），供日期类筛选的快捷填充。 */
function relativeDatePresets(): { label: string; from: string; to: string }[] {
	const today = new Date();
	const d = (off: number) => {
		const x = new Date(today);
		x.setDate(x.getDate() - off);
		return dayKey(x.getTime());
	};
	return [
		{ label: "近 7 天", from: d(6), to: dayKey(today.getTime()) },
		{ label: "近 30 天", from: d(29), to: dayKey(today.getTime()) },
		{ label: "近 90 天", from: d(89), to: dayKey(today.getTime()) },
		{ label: "今年", from: `${today.getFullYear()}-01-01`, to: dayKey(today.getTime()) },
	];
}

/** 预设的日期取值随当天计算（不能做成模块常量，否则跨天不准）。 */
function presetList(): Preset[] {
	return [
		{ label: "未读", kind: "status", value: "未读", title: "阅读状态 = 未读" },
		{ label: "在读", kind: "status", value: "在读", title: "阅读状态 = 在读" },
		{ label: "已读", kind: "status", value: "已读", title: "阅读状态 = 已读" },
		{ label: "评分 ≥5", kind: "rating", value: ">=5", title: "评分 >= 5" },
		{
			label: "近 7 天改过",
			kind: "dateModified",
			value: `>=${dayKey(Date.now() - 6 * 86400000)}`,
			title: "修改日期在最近 7 天内",
		},
		{ label: "久未动", kind: "idle", value: "是", title: "超过 90 天没动过（未读/在读）" },
		{ label: "超期", kind: "overdue", value: "是", title: "在读且计划日期已过" },
	];
}

const MAX_DOCS = 2000;
const MAX_MATCHES = 5000;
const PAGE_SIZE = 100;
/** 读取并发（读盘是主要瓶颈，适度提高并发）。 */
const READ_CONCURRENCY = 24;
/**
 * 结果区**实际渲染**的 DOM 条数上限（2026-11-21 从 300 提到 1200）。
 * 不上 JS 虚拟滚动的理由：本视图的键盘导航 / 折叠 / 分组头 / 重复徽标 / 沉底项
 * 全都建立在 `renderedIndexes` 与 DOM 顺序上，真虚拟化要重写这整套，风险远大于收益。
 * 改用 CSS 原生虚拟化：`.vc-search-hit-card` 加 `content-visibility:auto`，
 * 浏览器自己跳过视口外卡片的布局与绘制，DOM 全在但滚动不卡。
 * 上限仍留 1200（不是 MAX_MATCHES=5000）：一次 createDiv 5000 张卡也要 1~2 秒，
 * 1200 已经能覆盖绝大多数检索；到顶后提示收窄条件。
 */
const MAX_RENDERED = 1200;
/** 单篇超过该字符数不入缓存（避免个别巨型文件把缓存撑爆）。 */
const MAX_FILE_CHARS = 3_000_000;
/** 输入去抖（毫秒）。 */
const DEBOUNCE_MS = 220;

/** 模块级共享缓存：跨视图开关、跨多次搜索复用，避免反复读盘。 */
const sharedCache = new ContentCache(120_000_000);

interface SearchMatch {
	file: TFile;
	/** 命中位置（正文字符下标，-1 表示未知 / 无关键词的筛选浏览）。 */
	offset: number;
	length: number;
	titleHit: boolean;
	/** 用于点击时重定位的代表词（all 组首词，否则 any 组首词）。 */
	term: string;
	/** 标题模式命中：单条标题（level/text/line），点击跳标题行。普通搜索不含此项。 */
	heading?: { level: number; text: string; line: number };
	/** 普通模式的命中段落全文（用于展示与「展开整段」）。 */
	para?: string;
}

/** 模块一的条件行：叶子（词 / 短语）或组（含子行，替代括号）。 */
interface ExprRow {
	id: string;
	connector: ExprConnector;
	not: boolean;
	kind: "leaf" | "group";
	/** 叶子文本（组为空）。 */
	text: string;
	/** 叶子：强制短语（合并为词组）。 */
	phrase: boolean;
	/** 组：子行。 */
	children: ExprRow[];
	/** 组：组内默认逻辑是否为 OR。 */
	innerOr: boolean;
	/** 组：UI 折叠态。 */
	collapsed: boolean;
	/**
	 * 这一行是**由搜索框文本生成**的（2026-11-16）：文本里没这个词了就删掉、否定性以文本为准。
	 * 用户手动改过（连接符 / 否 / 短语）的行会把它清成 false，从此永久保留。
	 * 详见 `core/query-sync.ts` 文件头。
	 */
	fromQuery?: boolean;
}

function dayKey(ms: number): string {
	const d = new Date(ms);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 新建一行（叶子或组）。 */
function newRow(kind: "leaf" | "group", text = "", connector: ExprConnector = "and"): ExprRow {
	return {
		id: `rw-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
		connector,
		not: false,
		kind,
		text,
		phrase: false,
		children: [],
		innerOr: kind === "group",
		collapsed: false,
	};
}

/** 深拷贝行树（撤销快照用）。 */
function cloneRows(rows: ExprRow[]): ExprRow[] {
	return rows.map((r) => ({ ...r, children: cloneRows(r.children) }));
}

/** 扁平取出所有叶子（标签区 / 高亮 / 复制）。 */
function flattenLeaves(rows: ExprRow[]): ExprRow[] {
	const out: ExprRow[] = [];
	const walk = (rs: ExprRow[]) => {
		for (const r of rs) {
			if (r.kind === "leaf") out.push(r);
			else walk(r.children);
		}
	};
	walk(rows);
	return out;
}

/** 定位某行在树中的父列表与下标（编辑用）。 */
function findParent(rows: ExprRow[], id: string): { list: ExprRow[]; index: number } | null {
	for (let i = 0; i < rows.length; i++) {
		if (rows[i].id === id) return { list: rows, index: i };
		const sub = findParent(rows[i].children, id);
		if (sub) return sub;
	}
	return null;
}

/** 由表达式还原行树（收藏恢复用）。 */
function rowsFromExpr(level: ExprLevel): ExprRow[] {
	const out: ExprRow[] = [];
	for (const it of level.items) {
		if (it.operand.kind === "leaf") {
			const r = newRow("leaf", it.operand.text, it.connector);
			r.not = it.not;
			r.phrase = it.operand.phrase;
			out.push(r);
		} else {
			const g = newRow("group", "", it.connector);
			g.not = it.not;
			g.children = rowsFromExpr(it.operand.level);
			g.innerOr = it.operand.level.items.some((x, i) => i > 0 && x.connector === "or");
			out.push(g);
		}
	}
	return out;
}

export class AiSearchView extends ItemView {
	private plugin: VaultChangelog;

	// ── 查询状态 ──
	private query = "";
	private mode: MatchMode = "all";
	/** 全段匹配：要求每个窗口（行/段/章节）都满足条件，而非"存在某个窗口满足"。仅窗口模式生效。 */
	private fullScope = false;
	private fullScopeBtn!: HTMLButtonElement;
	private timer: number | null = null;
	/** 查询代次：新查询自增，旧查询即中止。 */
	private runId = 0;
	private matches: SearchMatch[] = [];
	private visible = 0;
	/** 键盘选中的结果下标（-1 = 未选中）。 */
	private selectedIndex = -1;

	// ── DOM 引用 ──
	private inputEl!: HTMLTextAreaElement;
	private clearBtn!: HTMLButtonElement;
	private advBtn!: HTMLButtonElement;
	private titleBtn!: HTMLButtonElement;
	private phraseBtn!: HTMLButtonElement;
	private phraseListBtn!: HTMLButtonElement;
	private phrasePanelEl!: HTMLElement;
	/** 待查片段 → 库内命中次数（批量统计后填充，仅内存，不落盘）。 */
	private phraseHits = new Map<string, number>();
	private favOnlyBtn!: HTMLButtonElement;
	private moreBtn!: HTMLButtonElement;
	private explainEl!: HTMLElement;
	private statusEl!: HTMLElement;
	private chipEl!: HTMLElement;
	private advPanelEl!: HTMLElement;
	private tagAreaEl!: HTMLElement;
	private tagActionEl!: HTMLElement;
	private rowsEl!: HTMLElement;
	private overflowEl!: HTMLElement;
	private snackEl!: HTMLElement;
	private translateEl!: HTMLElement;
	private suggestEl!: HTMLElement;
	private suggestItems: Array<{ text: string; saved?: SavedSearch }> = [];
	private suggestIdx = -1;
	private filterPanelEl!: HTMLElement;
	private savedPanelEl!: HTMLElement;
	private resultsEl!: HTMLElement;
	/** 结果集内自动标重：match idx -> 同组全部 idx（含自身，长度 ≥2）。renderResults 开头重算。 */
	private dupSiblings = new Map<number, number[]>();
	/** 已展开的重复组（键=组内最小 idx，重排后 idx 变 → 每次检索清空）。默认折叠只显首条。 */
	private expandedDupGroups = new Set<number>();

	// ── 其它 ──
	/** 落盘缓存是否已载入（会话内只载一次）。 */
	private cacheLoaded = false;
	/** 筛选条件（chip）。默认多条隐含 AND；可逐条设「排除」或「或」。 */
	private chips: FilterChip[] = [];
	/** 模块二卡片折叠态（默认折叠，省屏）。 */
	private filterCollapsed = true;
	/** 模块一：条件行树（叶子=词/短语；组=子层，替代括号）。搜索框是词的唯一来源。 */
	private rows: ExprRow[] = [];
	/** 新词默认连接符（默认 AND，贴合"空格=且"直觉）。 */
	private defaultConnector: ExprConnector = "and";
	/** 当前被点选、等待赋逻辑的行 id。 */
	private selectedRowId: string | null = null;
	/** 标签多选模式（用于「合并为词组」）。 */
	private tagMulti = false;
	private multiSel = new Set<string>();
	/** 行多选模式（用于「合并为组」）。 */
	private rowMulti = false;
	private rowSel = new Set<string>();
	/** 撤销栈（深拷贝的行树快照）。 */
	private undoStack: ExprRow[][] = [];
	/** 撤销提示条计时器。 */
	private snackTimer: number | null = null;
	/** 跳转定位的延迟补滚计时器（视图关闭时清掉，避免悬空定时器）。 */
	private revealTimers: number[] = [];
	/** 仅看收藏开关：结果只保留被星标的笔记。 */
	private favOnly = false;
	/** 标题模式：只搜标题/大纲，结果显示标题而非正文。 */
	private titleOnly = false;
	/** 片段模式：把整串输入当一句话精确匹配，列出全库每个出现位置（与标题模式互斥）。 */
	private phraseOnly = false;
	/** 结果按 md 文件聚合显示（Obsidian 风格）。 */
	private groupByFile = true;
	/** 折叠的文件分组（按文件聚合时点分组头切换）；重新搜索时清空。仅 `foldAllMode=false` 时有意义。 */
	private collapsedFiles = new Set<string>();
	/**
	 * 「折叠全部文件」持久模式：开启后**一律默认折叠**，包括点「显示更多」后才加载出来的文件。
	 * 血案：早前「折叠全部」只把**当时已显示**的文件塞进 `collapsedFiles`，
	 * 点「显示更多」加载的新文件不在集合里 → 新内容全部是展开的，折叠态"漏"了。
	 * 故改为模式开关 + 例外集合：新文件天然折叠，只有逐一展开过的才例外。
	 */
	private foldAllMode = false;
	/** `foldAllMode` 打开后被单独点开（展开）的文件。 */
	private expandedInFoldAll = new Set<string>();
	/** 每个文件的关键词命中**总次数**（分组头右侧计数）；只筛不搜时不统计。 */
	private hitCounts = new Map<string, number>();
	/** 每个文件的相关度（由 命中次数 + 标题命中 算得，按 path 缓存；每次检索清空）。 */
	private scoreCache = new Map<string, number>();
	/** BM25 语料统计（一次扫描期累计 df/N/avgdl；每次检索重置）。 */
	private rankCorpus: RankCorpus = createRankCorpus();
	/** 每个文件的 per-term 词频（BM25 用；正文搜索时填充，其余模式为空）。 */
	private docTf = new Map<string, Map<string, number>>();
	/** 每个文件的正文长度（BM25 长度归一化用）。 */
	private docLen = new Map<string, number>();
	/** 本轮最高 BM25 分（用于把分数归一成「匹配度 %」展示）。 */
	private topScore = 0;
	/**
	 * 相关性序快照：`sortMatchesByFeedback` 排好后把每个 match 的名次记下。
	 * 「排序：相关性」据此恢复顺序（切到时间排序再切回不会残留在时间序）。
	 * 用 WeakMap 避免 path#offset 撞键；`relRankReady=false` 表示尚未排过（如测试直接注入 matches），
	 * 此时保持原序 —— 同时避免每次 render 都重跑反馈排序（会破坏「反馈惰性生效」契约）。
	 */
	private relRank = new WeakMap<object, number>();
	private relRankReady = false;
	/** 本次实际渲染出的 matches 下标（折叠会跳过某些文件）——键盘上下选择只能在这个序列里移动。 */
	private renderedIndexes: number[] = [];
	/** 2026-12-05：折叠/展开全部文件分组改成两颗固定语义图标钮（原来一颗文字钮语义翻转）。 */
	private foldAllExpandBtn!: HTMLButtonElement;
	private foldAllCollapseBtn!: HTMLButtonElement;
	private rbar!: HTMLElement;
	/** 已展开整段内容的卡片键（path#offset）。 */
	private expanded = new Set<string>();
	/** 结果排序口径（会话内记忆）：rel = 检索器原始序；mtime/ctime = 笔记时间新→旧。 */
	private sortBy: "rel" | "mtime" | "ctime" = "rel";
	/** 收藏夹面板当前分页签。 */
	private savedTab: "search" | "note" | "stats" = "search";
	/**
	 * 是否已展开「沉底项」（判为不相关的笔记）。2026-10-06。
	 * 默认 false —— 它们排到列表末尾且最容易被 MAX_RENDERED 截掉，
	 * 但**不该默认占满屏**（那会让"排序生效"变成"结果被噪音撑爆"）。
	 */
	private showSunk = false;
	/** 输入法组合态标志（中文 IME 组合期间不触发搜索、不 preventDefault）。 */
	private composing = false;
	private keyHandler = (e: KeyboardEvent) => this.onKeyDown(e);

	constructor(leaf: WorkspaceLeaf, plugin: VaultChangelog) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return AI_SEARCH_VIEW_TYPE;
	}

	getDisplayText(): string {
		return "高级搜索";
	}

	getIcon(): string {
		return "search";
	}

	async onOpen(): Promise<void> {
		const root = this.containerEl.children[1] as HTMLElement;
		root.empty();
		root.addClass("vc-search-view");
		const body = root.createDiv({ cls: "vc-search-body" });

		// ── 工具区：搜索框独占一行（自动增高，长文本可见） ──
		const toolbar = body.createDiv({ cls: "vc-search-toolbar" });
		const inputRow = toolbar.createDiv({ cls: "vc-search-inputrow" });
		const input = inputRow.createEl("textarea", { cls: "vc-search-input" });
		input.rows = 1;
		input.placeholder = "搜索正文…（回车搜索，↓ 进入结果；Shift+回车换行）";
		input.setAttribute("aria-label", "搜索关键词");
		this.inputEl = input;
		const autoGrow = () => {
			input.style.height = "auto";
			input.style.height = Math.min(input.scrollHeight, 140) + "px";
		};

		this.clearBtn = inputRow.createEl("button", { cls: "vc-search-iconbtn", text: "✕" });
		this.clearBtn.title = "清空关键词";
		this.clearBtn.setAttribute("aria-label", "清空关键词");
		this.clearBtn.style.display = "none";
		this.clearBtn.addEventListener("click", () => {
			this.query = "";
			input.value = "";
			autoGrow();
			this.updateClearBtn();
			this.hideSuggest();
			this.updateExplain();
			input.focus();
			void this.run();
		});

		// ── 后台自动补全（搜索历史 / 收藏搜索式） ──
		this.suggestEl = inputRow.createDiv({ cls: "vc-search-suggest" });
		this.suggestEl.style.display = "none";

		// ── 常驻：分词标签区（切词 → 纠正 → 赋逻辑） ──
		this.tagAreaEl = toolbar.createDiv({ cls: "vc-search-tags" });
		this.tagActionEl = toolbar.createDiv({ cls: "vc-search-tagactions" });
		this.tagActionEl.style.display = "none";

		// ── 收敛为两个按钮：高级搜索（全部高级选项） / 标题（标题大纲搜索） ──
		const btnRow = toolbar.createDiv({ cls: "vc-search-btnrow" });
		this.advBtn = btnRow.createEl("button", { cls: "vc-search-toolbtn", text: "高级搜索" });
		this.advBtn.title = "匹配范围 / 筛选 / 关键词分组 / 收藏夹";
		this.advBtn.addEventListener("click", () => this.togglePanel(this.advPanelEl, this.advBtn));
		this.titleBtn = btnRow.createEl("button", { cls: "vc-search-toolbtn", text: "标题" });
		this.titleBtn.title = "只搜标题/大纲：结果显示标题与层级，点击跳转";
		this.titleBtn.setAttribute("aria-pressed", "false");
		this.titleBtn.addEventListener("click", () => {
			this.titleOnly = !this.titleOnly;
			if (this.titleOnly) this.phraseOnly = false; // 两种模式互斥
			input.placeholder = this.titleOnly
				? "搜索标题/大纲…"
				: "搜索正文…（回车搜索，↓ 进入结果；Shift+回车换行）";
			this.updateBadges();
			this.updateExplain();
			void this.run();
		});
		// 片段模式：整串短语精确检索（找重复片段用）
		this.phraseBtn = btnRow.createEl("button", { cls: "vc-search-toolbtn", text: "片段" });
		this.phraseBtn.title =
			"把整段输入当作一句话精确匹配（不切词），列出它在库里出现的每一个位置，点击可跳转";
		this.phraseBtn.addEventListener("click", () => {
			this.phraseOnly = !this.phraseOnly;
			if (this.phraseOnly) this.titleOnly = false; // 两种模式互斥
			input.placeholder = this.phraseOnly
				? "粘贴一段文本，找出它在库里出现的所有位置…"
				: "搜索正文…（回车搜索，↓ 进入结果；Shift+回车换行）";
			this.updateBadges();
			this.updateExplain();
			void this.run();
		});

			// 待查片段清单：保存过的片段可一键重跑检索（找重复片段用）
		// 2026-10-25 按钮收敛：低频入口挪进 ⋯（按钮本体保留但隐藏，togglePanel 还要拿它挂 is-active）
		this.phraseListBtn = btnRow.createEl("button", { cls: "vc-search-toolbtn", text: "片段清单" });
		this.phraseListBtn.title = "保存 / 重跑待查片段（找重复片段用）";
		this.phraseListBtn.style.display = "none";
		this.phraseListBtn.addEventListener("click", () =>
			this.togglePanel(this.phrasePanelEl, this.phraseListBtn),
		);

		// 2026-12-02 任务③：原来「展开 / 收起全部段落」藏在 ⋯ 里，找重复片段时它是最高频动作，
		// 放到按钮行做两颗纯图标，各管一件事（原来是一颗来回切换，按两次才知道回到哪）。
		iconBtn(btnRow, ICON_EXPAND_ALL, "全部展开 · 命中段落", "vc-search-iconbtn vc-search-expandall", () => this.setExpandAll(true));
		iconBtn(btnRow, ICON_COLLAPSE_ALL, "全部收起 · 命中段落", "vc-search-iconbtn vc-search-collapseall", () => this.setExpandAll(false));

		// ⋯ 溢出菜单（2026-10-25 起桌面也显示：排序 / 低频操作都收在这里，直给按钮只留高频）
		this.moreBtn = btnRow.createEl("button", { cls: "vc-search-toolbtn vc-search-morebtn", text: "⋯" });
		this.moreBtn.title = "更多操作（排序 / 片段清单 / 展开全部段落 / 重建缓存…）";
		this.moreBtn.setAttribute("aria-label", "更多操作");
		this.moreBtn.addEventListener("click", () => {
			const show = this.overflowEl.style.display === "none";
			this.overflowEl.style.display = show ? "" : "none";
			this.moreBtn.classList.toggle("is-active", show);
			if (show) this.renderOverflow();
		});
		this.overflowEl = toolbar.createDiv({ cls: "vc-search-overflow" });
		this.overflowEl.style.display = "none";

		// 待查片段面板（默认隐藏）
		this.phrasePanelEl = toolbar.createDiv({ cls: "vc-search-panel vc-search-phrasepanel" });
		this.phrasePanelEl.style.display = "none";
		this.renderPhrasePanel();

		input.addEventListener("compositionstart", () => { this.composing = true; });
		input.addEventListener("compositionend", () => { this.composing = false; this.schedule(); });
		input.addEventListener("input", () => {
			this.query = input.value;
			autoGrow();
			this.updateClearBtn();
			this.syncTagsFromQuery();
			this.updateSuggest();
			this.updateExplain();
			if (!this.composing) this.schedule();
		});
		input.addEventListener("keydown", (e) => {
			// ★ 中文输入法组合态：组合期间不触发搜索、不 preventDefault（否则会干扰候选词选择）
			if (this.composing || (e as KeyboardEvent).isComposing) return;
			// 补全列表打开时优先导航补全（不让 ↓ 跳到结果区）
			if (this.suggestOpen()) {
				if (e.key === "ArrowDown" || e.key === "ArrowUp") {
					e.preventDefault();
					e.stopPropagation();
					this.moveSuggest(e.key === "ArrowDown" ? 1 : -1);
					return;
				}
				if (e.key === "Enter") {
					e.preventDefault();
					e.stopPropagation();
					this.acceptSuggest();
					return;
				}
				if (e.key === "Escape") {
					e.stopPropagation();
					this.hideSuggest();
					return;
				}
			}
			if (e.key === "Enter" && !e.shiftKey) {
				e.preventDefault();
				void this.run();
			}
		});
		input.addEventListener("blur", () => window.setTimeout(() => this.hideSuggest(), 150));

		// ── 高级面板（默认隐藏）：匹配范围 + 筛选 + 关键词分组 + 收藏夹 ──
		this.advPanelEl = body.createDiv({ cls: "vc-search-panel vc-search-advpanel" });
		this.advPanelEl.style.display = "none";

		this.advPanelEl.createDiv({
			cls: "vc-search-panel-label",
			text: "作用域：正向条件要「共同」落在同一范围（全文 / 某一行 / 某一段 / 某章节）；「非」恒按整篇排除",
		});
		const modesRow = this.advPanelEl.createDiv({ cls: "vc-search-modesrow" });
		const modes = modesRow.createDiv({ cls: "vc-search-modes" });
		for (const m of MODES) {
			const b = modes.createEl("button", {
				cls: "vc-search-mode" + (this.mode === m.id ? " is-active" : ""),
				text: m.label,
			});
			b.title = m.title;
			b.dataset.mode = m.id;
			b.addEventListener("click", () => {
				if (this.mode === m.id) return;
				this.mode = m.id;
				this.syncModeButtons();
				this.updateExplain();
				void this.run();
			});
		}
		// 「全段」开关：把窗口判定从"存在某窗口满足"收紧为"每个窗口都满足"
		this.fullScopeBtn = modes.createEl("button", {
			cls: "vc-search-ghostbtn vc-search-fullscope",
			text: "全段",
		});
		this.fullScopeBtn.addEventListener("click", () => {
			this.fullScope = !this.fullScope;
			this.syncModeButtons();
			this.updateExplain();
			void this.run();
		});
		this.syncModeButtons();
		const modeTools = modesRow.createDiv({ cls: "vc-search-modetools" });
		const saveSearch = modeTools.createEl("button", { cls: "vc-search-ghostbtn", text: "☆ 收藏此搜索" });
		saveSearch.title = "把当前关键词、匹配模式与筛选条件存为命名搜索式，下次一键恢复";
		saveSearch.addEventListener("click", () => void this.saveCurrentSearch());
		this.favOnlyBtn = modeTools.createEl("button", { cls: "vc-search-ghostbtn", text: "★ 仅看收藏" });
		this.favOnlyBtn.title = "只显示已星标收藏的笔记（再次点击取消）";
		this.favOnlyBtn.addEventListener("click", () => void this.toggleFavOnly());

		// 模块一：条件行（由分词标签生成，可调连接符/顺序）
		this.advPanelEl.createDiv({ cls: "vc-search-panel-label", text: "条件（模块一：点标签赋逻辑）" });
		this.rowsEl = this.advPanelEl.createDiv({ cls: "vc-search-rows" });

		// 筛选面板（高级面板内常显）
		this.filterPanelEl = this.advPanelEl.createDiv({ cls: "vc-search-panel vc-search-filterpanel" });
		this.buildFilterPanel();

		// 收藏夹面板（高级面板内常显）
		this.savedPanelEl = this.advPanelEl.createDiv({ cls: "vc-search-panel vc-search-saved" });

		// ── 元信息行：左=搜索含义，右=状态/命中数 ──
		const meta = body.createDiv({ cls: "vc-search-meta" });
		this.explainEl = meta.createDiv({ cls: "vc-search-explain" });
		this.statusEl = meta.createDiv({ cls: "vc-search-status" });

		// ── chip 摘要行 ──
		this.chipEl = body.createDiv({ cls: "vc-search-chips" });

		// ── 结果工具条：按文件聚合（可折叠/展开全部）/ 展开整段 ──
		const rbar = body.createDiv({ cls: "vc-search-resultsbar" });
		this.rbar = rbar;
		const groupBtn = rbar.createEl("button", {
			cls: "vc-search-ghostbtn" + (this.groupByFile ? " is-active" : ""),
			text: "按文件聚合",
		});
		groupBtn.title = "把同一篇笔记的多条命中合并到一个文件分组下（Obsidian 风格）；点分组头可折叠该文件";
		groupBtn.addEventListener("click", () => {
			this.groupByFile = !this.groupByFile;
			groupBtn.classList.toggle("is-active", this.groupByFile);
			const show = this.groupByFile ? "" : "none";
			this.foldAllExpandBtn.style.display = show;
			this.foldAllCollapseBtn.style.display = show;
			this.renderResults(this.kwTexts());
		});
		this.foldAllExpandBtn = iconBtn(
			rbar,
			ICON_EXPAND_ALL,
			"展开全部文件 · 分组",
			"vc-search-iconbtn vc-search-foldall-expand",
			() => this.setAllFileGroupsCollapsed(false),
		);
		this.foldAllCollapseBtn = iconBtn(
			rbar,
			ICON_COLLAPSE_ALL,
			"折叠全部文件 · 分组",
			"vc-search-iconbtn vc-search-foldall-collapse",
			() => this.setAllFileGroupsCollapsed(true),
		);
		this.foldAllExpandBtn.style.display = this.groupByFile ? "" : "none";
		this.foldAllCollapseBtn.style.display = this.groupByFile ? "" : "none";
		// 「展开全部段落」2026-10-25 收进 ⋯（低频；直给按钮只留「按文件聚合 / 折叠全部文件」）

		// ── 结果区（可聚焦，支持键盘上下选择） ──
		this.resultsEl = body.createDiv({ cls: "vc-search-results" });
		this.resultsEl.tabIndex = 0;
		this.resultsEl.setAttribute("role", "listbox");
		this.resultsEl.setAttribute("aria-label", "搜索结果");

		// ── 撤销提示条（贴底，破坏性操作后可回退） ──
		this.snackEl = body.createDiv({ cls: "vc-search-snack" });
		this.snackEl.style.display = "none";

		// ── 底部：复制（格式 + 范围） + 重建缓存 ──
		const foot = body.createDiv({ cls: "vc-search-foot" });
		const fmtSel = foot.createEl("select", { cls: "vc-search-op" }) as HTMLSelectElement;
		fmtSel.setAttribute("aria-label", "复制格式");
		for (const f of [
			{ id: "wiki", label: "格式：[[文件名]]" },
			{ id: "path", label: "格式：完整路径" },
			{ id: "md", label: "格式：[文件名](路径)" },
		]) fmtSel.createEl("option", { value: f.id, text: f.label });
		fmtSel.value = this.plugin.settings.copyFormat ?? "wiki";
		fmtSel.addEventListener("change", () => {
			this.plugin.settings.copyFormat = fmtSel.value as CopyFormat;
			void this.plugin.saveSettings();
			this.renderResults(this.kwTexts()); // 刷新卡片复制按钮的提示
		});
		const scopeSel = foot.createEl("select", { cls: "vc-search-op" }) as HTMLSelectElement;
		scopeSel.setAttribute("aria-label", "复制范围");
		for (const s of [
			{ id: "all", label: "范围：全部命中" },
			{ id: "visible", label: "范围：当前可见" },
		]) scopeSel.createEl("option", { value: s.id, text: s.label });
		scopeSel.value = this.plugin.settings.copyScope ?? "all";
		scopeSel.addEventListener("change", () => {
			this.plugin.settings.copyScope = scopeSel.value as CopyScope;
			void this.plugin.saveSettings();
		});
		const copyAll = foot.createEl("button", { cls: "vc-search-more", text: "复制全部（Markdown 列表）" });
		copyAll.addEventListener("click", () => this.copyAll());
		// 「重建缓存」2026-10-25 收进 ⋯（低频维护操作，不该常驻底栏）

		// ── 贴底操作栏：翻译行 + [检索] [清空]（sticky，条件再长也在） ──
		const bar = body.createDiv({ cls: "vc-search-actionbar" });
		this.translateEl = bar.createDiv({ cls: "vc-search-translate" });
		this.translateEl.setAttribute("aria-live", "polite");
		const actions = bar.createDiv({ cls: "vc-search-actions" });
		const go = actions.createEl("button", { cls: "vc-search-go", text: "检索" });
		go.title = "立即执行检索";
		go.addEventListener("click", () => void this.run());
		const clr = actions.createEl("button", { cls: "vc-search-clearall", text: "清空" });
		clr.title = "清空关键词、条件与筛选（需二次确认）";
		let armed = false;
		let armTimer: number | null = null;
		clr.addEventListener("click", () => {
			if (!armed) {
				armed = true;
				clr.textContent = "确认清空？";
				clr.addClass("is-arm");
				armTimer = window.setTimeout(() => {
					armed = false;
					clr.textContent = "清空";
					clr.removeClass("is-arm");
				}, 3000);
				return;
			}
			if (armTimer) window.clearTimeout(armTimer);
			armed = false;
			clr.textContent = "清空";
			clr.removeClass("is-arm");
			this.clearAll();
		});

		// ── 防跟踪丢失：笔记重命名 / 移动时同步收藏的 path ──
		const vaultAny = this.app.vault as unknown as { on?: unknown };
		if (typeof vaultAny.on === "function") {
			this.registerEvent(
				this.app.vault.on("rename", (file, oldPath) => {
					if (!(file instanceof TFile)) return;
					const hit = this.plugin.settings.favoriteNotes.find((f) => f.path === oldPath);
					if (!hit) return;
					hit.path = file.path;
					void this.plugin.saveSettings();
					this.refreshSavedIfOpen();
				}),
			);
			this.registerEvent(this.app.vault.on("delete", () => this.refreshSavedIfOpen()));
		}

		// 键盘：挂在整块视图上（输入框也冒泡到此），关视图时移除
		this.containerEl.addEventListener("keydown", this.keyHandler);

		// 「回到搜索」胶囊跟随活动文档显隐：切到别的笔记立刻隐藏，切回来再出现（不当噪音）
		// 与下方 vault.on 同样先探测：精简的 workspace 桩（单测 / 老版本）可能没有 on()，
		// 裸调用会让整个 onOpen 抛错（搜索视图直接空白）。
		const wsAny = this.app.workspace as unknown as { on?: unknown };
		if (typeof wsAny.on === "function") {
			this.registerEvent(
				this.app.workspace.on("active-leaf-change", () => refreshSearchReturn(this.plugin)),
			);
			this.registerEvent(
				this.app.workspace.on("layout-change", () => refreshSearchReturn(this.plugin)),
			);
		}

		this.updateClearBtn();
		this.updateBadges();
		this.renderChips();
		this.renderTags();
		this.renderRows();
		this.updateExplain();
		this.statusEl.textContent =
			"提示：空格切词后，点标签可设「且 / 或 / 非」；输入里写「否词」（如 否明朝）= 排除含该词的笔记；短语请勾选后「合并为词组」。";
		this.renderEmptyState();
		input.focus();

		// 后台载入 + 预热：首次可能慢，但之后搜索只花"匹配"的时间（实测仅几十毫秒）
		void this.warmUp();
	}

	async onClose(): Promise<void> {
		if (this.timer) window.clearTimeout(this.timer);
		for (const t of this.revealTimers) window.clearTimeout(t);
		this.revealTimers.length = 0;
		// 搜索视图关掉 → 「回到搜索」胶囊必须一起消失（否则点了没反应）
		hideSearchReturn();
		this.containerEl.removeEventListener("keydown", this.keyHandler);
		// 关闭时顺手落盘（下次打开直接命中缓存）
		void this.persist();
		this.contentEl.empty();
	}

	/**
	 * 回程入口（「回到搜索」胶囊）专用：后台标签页被内核卸载重建后 `matches` 会清空，
	 * 这里按原条件补跑一次，保证"回到搜索"看到的是结果而不是一张空列表。
	 * 已有关键词/筛选时才有必要重跑；空条件本来就没有结果，直接返回。
	 */
	ensureResults(): void {
		if (this.matches.length) return;
		if (!this.query.trim() && !this.chips.length) return;
		void this.run();
	}

	// ─────────────────────────── 键盘导航 ───────────────────────────

	private onKeyDown(e: KeyboardEvent): void {
		const t = e.target as HTMLElement | null;
		const tag = t?.tagName;
		const inField = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";

		// Ctrl/Cmd+Z：撤销最近一次破坏性操作（合并为组 / 取消组 / 删除）
		if ((e.ctrlKey || e.metaKey) && (e.key === "z" || e.key === "Z") && !inField) {
			e.preventDefault();
			this.undo();
			return;
		}

		if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			// 输入框内按下（且是搜索框）→ 进入/移动结果选择；其它字段不劫持
			if (inField && t !== this.inputEl) return;
			if (!this.matches.length) return;
			e.preventDefault();
			this.moveSelection(e.key === "ArrowDown" ? 1 : -1);
			return;
		}
		if (e.key === "Enter") {
			// 字段自行处理回车（搜索框回车=搜索、筛选取值回车交给输入框）
			if (inField) return;
			const m = this.matches[this.selectedIndex];
			if (m) {
				e.preventDefault();
				void this.openMatch(m);
			}
			return;
		}
		if (e.key === "Escape") {
			if (!inField) {
				this.selectedIndex = -1;
				this.applySelection();
			}
			this.inputEl.focus();
		}
	}

	/**
	 * 键盘上/下选择：只在**实际渲染出的卡片**之间移动（renderedIndexes）。
	 * ★ 折叠文件后卡片数 < matches 数，若仍按 matches 下标移动就会"选中看不见的项"（回车打开错的东西）。
	 */
	private moveSelection(delta: number): void {
		const list = this.renderedIndexes;
		if (!list.length) return;
		const cur = list.indexOf(this.selectedIndex);
		const next = cur < 0 ? (delta > 0 ? 0 : list.length - 1) : Math.max(0, Math.min(list.length - 1, cur + delta));
		this.selectedIndex = list[next];
		this.applySelection();
		this.resultsEl.focus();
	}

	private applySelection(): void {
		const cards = Array.from(this.resultsEl.querySelectorAll<HTMLElement>(".vc-search-hit-card"));
		// 用 data-idx（matches 下标）匹配，而不是 DOM 顺序——折叠会让两者错位
		for (const c of cards) {
			const on = Number(c.dataset.idx) === this.selectedIndex;
			c.classList.toggle("is-selected", on);
			c.setAttribute("aria-selected", String(on));
		}
		const el = cards.find((c) => Number(c.dataset.idx) === this.selectedIndex) ?? null;
		// 无障碍：listbox 的 activedescendant 指向当前选中项
		this.resultsEl.setAttribute("aria-activedescendant", el ? el.id : "");
		if (el?.scrollIntoView) el.scrollIntoView({ block: "nearest" });
	}

	/** 结果卡片元数据徽标：评分 / 阅读状态 / 标签数（取自 metadataCache，零读盘成本）。 */
	private fileBadges(file: TFile): { text: string; cls: string; title: string }[] {
		const meta = this.app.metadataCache.getFileCache(file);
		const fm = (meta?.frontmatter ?? {}) as Record<string, unknown>;
		const out: { text: string; cls: string; title: string }[] = [];
		const rating = fm["评分"];
		if (rating != null && !Number.isNaN(Number(rating))) {
			out.push({ text: `★${rating}`, cls: "is-rating", title: `评分 ${rating}` });
		}
		const status = fm["阅读状态"];
		if (status) out.push({ text: String(status), cls: "is-status", title: `阅读状态：${status}` });
		const tags = (meta?.tags ?? []) as Array<{ tag: string }>;
		if (tags.length) out.push({ text: `#${tags.length}`, cls: "is-tag", title: tags.map((t) => t.tag).join("、") });
		return out;
	}

	/** 空态即入口：无关键词无筛选时，展示最近搜索，点一下即可复用。 */
	private renderEmptyState(): void {
		this.resultsEl.empty();
		this.rbar.style.display = "none";
		const raw = this.plugin.settings.searchHistory ?? [];
		// 置顶的排前面（稳定排序，组内保持原顺序）
		const hist = [...raw].sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
		const wrap = this.resultsEl.createDiv({ cls: "vc-search-empty" });
		if (!hist.length) {
			wrap.createDiv({ cls: "vc-search-empty-hint", text: "输入关键词开始搜索，或按条件浏览整个库。" });
			const browse = wrap.createEl("button", {
				cls: "vc-search-empty-browse",
				text: "按条件浏览",
			});
			browse.title = "打开高级面板的筛选区，不选关键词也能按标签 / 文件夹 / 属性浏览";
			browse.addEventListener("click", () => {
				const shown = this.togglePanel(this.advPanelEl, this.advBtn);
				if (shown && typeof this.filterPanelEl?.scrollIntoView === "function") {
					this.filterPanelEl.scrollIntoView({ block: "nearest" });
				}
			});
			return;
		}
		const head = wrap.createDiv({ cls: "vc-search-empty-head" });
		head.createSpan({ cls: "vc-search-empty-label", text: "最近搜索" });
		const clearBtn = head.createEl("button", { cls: "vc-search-ghostbtn", text: "清空历史" });
		clearBtn.title = "清空全部搜索历史";
		clearBtn.addEventListener("click", () => this.clearHistory());

		const row = wrap.createDiv({ cls: "vc-search-history" });
		for (const h of hist) {
			const chip = row.createDiv({ cls: "vc-search-hist-item" + (h.pinned ? " is-pinned" : "") });
			const main = chip.createEl("button", {
				cls: "vc-search-history-item",
				text: h.text,
			});
			main.title = `重新搜索：${h.text}`;
			main.addEventListener("click", () => {
				this.inputEl.value = h.text;
				this.query = h.text;
				this.updateClearBtn();
				void this.run();
			});
			const pin = chip.createEl("button", { cls: "vc-search-hist-pin", text: h.pinned ? "取消置顶" : "置顶" });
			pin.title = h.pinned ? "取消置顶" : "置顶（始终排在前面）";
			pin.addEventListener("click", (e) => {
				e.stopPropagation();
				this.toggleHistoryPin(h.text);
			});
			const del = chip.createEl("button", { cls: "vc-search-hist-del", text: "✕" });
			del.title = "从历史中删除";
			del.addEventListener("click", (e) => {
				e.stopPropagation();
				this.removeHistory(h.text);
			});
		}
	}

	/** 记录搜索历史（去重、最新在前、封顶）。 */
	private recordHistory(q: string): void {
		const v = q.trim();
		if (!v) return;
		const h = this.plugin.settings.searchHistory ?? [];
		const next = [{ text: v }, ...h.filter((x) => x.text !== v)].slice(0, HISTORY_MAX);
		const same =
			next.length === h.length &&
			next.every((x, i) => x.text === h[i].text && !!x.pinned === !!h[i].pinned);
		if (same) return;
		this.plugin.settings.searchHistory = next;
		void this.plugin.saveSettings();
	}

	private toggleHistoryPin(text: string): void {
		const h = this.plugin.settings.searchHistory ?? [];
		const hit = h.find((x) => x.text === text);
		if (!hit) return;
		hit.pinned = !hit.pinned;
		void this.plugin.saveSettings();
		this.renderEmptyState();
	}

	private removeHistory(text: string): void {
		this.plugin.settings.searchHistory = (this.plugin.settings.searchHistory ?? []).filter(
			(x) => x.text !== text,
		);
		void this.plugin.saveSettings();
		new Notice("已从搜索历史移除");
		this.renderEmptyState();
	}

	private clearHistory(): void {
		this.plugin.settings.searchHistory = [];
		void this.plugin.saveSettings();
		new Notice("已清空搜索历史");
		this.renderEmptyState();
	}

	// ─────────────────────────── 面板 / 徽标 ───────────────────────────

	/** 切换面板显隐，返回切换后是否可见。 */
	private togglePanel(panel: HTMLElement, btn: HTMLElement): boolean {
		const show = panel.style.display === "none";
		panel.style.display = show ? "" : "none";
		btn.classList.toggle("is-active", show);
		// #8：展开后把焦点移到面板内首个控件，避免焦点仍停在按钮上
		if (show) {
			const first = panel.querySelector("input,select,textarea,button") as HTMLElement | null;
			first?.focus();
		}
		return show;
	}

	private updateClearBtn(): void {
		this.clearBtn.style.display = this.query ? "" : "none";
	}

	private updateBadges(): void {
		const kw = flattenLeaves(this.rows).filter((t) => t.not || t.connector !== "and" || t.phrase).length;
		const n = this.plugin.settings.savedSearches.length + this.plugin.settings.favoriteNotes.length;
		const active = this.chips.length + kw + (n ? 1 : 0) + (this.favOnly ? 1 : 0);
		this.advBtn.textContent = active ? `高级搜索 ${active}` : "高级搜索";
		this.titleBtn.textContent = this.titleOnly ? "✓ 仅搜标题" : "标题";
		this.titleBtn.classList.toggle("is-active", this.titleOnly);
		this.titleBtn.setAttribute("aria-pressed", String(this.titleOnly));
		this.titleBtn.title = this.titleOnly
			? "仅搜标题已开启：结果与说明只按标题 / 大纲匹配；再点一次恢复搜正文"
			: "只搜标题/大纲：结果显示标题与层级，点击跳转";
		this.phraseBtn.classList.toggle("is-active", this.phraseOnly);
	}

	private syncModeButtons(): void {
		this.containerEl
			.querySelectorAll<HTMLElement>(".vc-search-mode")
			.forEach((b) => b.classList.toggle("is-active", b.dataset.mode === this.mode));
		// 「全段」只在窗口模式（行/段/章节）下有意义
		const usable = this.mode !== "all";
		this.fullScopeBtn.classList.toggle("is-active", this.fullScope && usable);
		this.fullScopeBtn.disabled = !usable;
		this.fullScopeBtn.title = usable
			? "要求每个窗口（行/段/章节）都满足条件，而非只要有一个窗口满足"
			: "仅对「同行 / 同段 / 章节」生效（当前为全文）";
	}

	/**
	 * 把行树翻译成「片段」序列（含可定位的行 id），顶部说明与底部翻译行共用。
	 *
	 * ★ 2026-11-16：混用「且 / 或」时必须给每段「且」补括号。
	 * 引擎是 **AND 先结合**（`evaluateLevel` 先按 or 切段、段内全 and），而说明原先直出
	 * `「A」 且 「B」 或 「C」`——中文里这句更容易读成 `A 且 (B 或 C)`，与引擎实际
	 * `(A 且 B) 或 C` 相反。用户按说明核对时就会误判成搜索坏了。
	 */
	private transLevel(rs: ExprRow[], innerOr: boolean): { text: string; rowId?: string }[] {
		// 组内统一「或」时 innerOr 覆盖各行的连接符；首行连接符无意义
		const connOf = (r: ExprRow, i: number): "and" | "or" =>
			i === 0 ? "and" : innerOr || r.connector === "or" ? "or" : "and";
		const hasOr = rs.some((r, i) => connOf(r, i) === "or");

		// 先按「或」切段（与 evaluateLevel 的切法一致），段内即一条 AND 链
		const segs: Array<{ toks: Array<{ text: string; rowId?: string }>; n: number }> = [];
		let cur: { toks: Array<{ text: string; rowId?: string }>; n: number } = { toks: [], n: 0 };
		rs.forEach((r, i) => {
			if (i > 0) {
				if (connOf(r, i) === "or") {
					segs.push(cur);
					cur = { toks: [], n: 0 };
				} else {
					cur.toks.push({ text: " 且 " });
				}
			}
			cur.toks.push(...this.transRow(r));
			cur.n += 1;
		});
		if (cur.n) segs.push(cur);

		const out: Array<{ text: string; rowId?: string }> = [];
		segs.forEach((s, idx) => {
			if (idx > 0) out.push({ text: " 或 " });
			if (hasOr && s.n > 1) {
				// 只有「混合了或」且「段内不止一条」才加括号：单条件层不该被括号淹没
				out.push({ text: "(" }, ...s.toks, { text: ")" });
			} else {
				out.push(...s.toks);
			}
		});
		return out;
	}

	/** 单行翻译（「整篇不含」前缀 + 叶子 / 组）。抽出来只为让 transLevel 专注于分句与括号。 */
	private transRow(r: ExprRow): { text: string; rowId?: string }[] {
		const toks: { text: string; rowId?: string }[] = [];
		if (r.not) toks.push({ text: "整篇不含 " });
		if (r.kind === "leaf") {
			toks.push({ text: r.phrase ? `短语「${r.text}」` : `「${r.text}」`, rowId: r.id });
			return toks;
		}
		toks.push({ text: "(" });
		toks.push(...this.transLevel(r.children, r.innerOr));
		toks.push({ text: ")", rowId: r.id });
		return toks;
	}

	/** 是否存在「非」条件（含被否定的组）——说明文案据此标注「整篇排除」。 */
	private hasNotRow(rs: ExprRow[] = this.rows): boolean {
		return rs.some((r) => r.not || (r.kind === "group" && this.hasNotRow(r.children)));
	}

	/** 刷新「搜索含义」：顶部纯文本 + 底部可点翻译行（点片段定位条件行）。 */
	private updateExplain(): void {
		const toks = this.transLevel(this.rows, false);
		const body = toks.map((t) => t.text).join("");
		// 「非」恒为整篇排除、与窗口无关；窗口说明只描述**正向条件**的共同落点。
		const scopeInner =
			this.mode === "line" ? "正向条件须落在同一行内" :
			this.mode === "block" ? "正向条件须落在同一段落内" :
			this.mode === "section" ? "正向条件须落在同一章节内" : "";
		const segs = [
			scopeInner,
			this.fullScope && this.mode !== "all" ? "每段都满足" : "",
			this.hasNotRow() ? "「非」按整篇排除" : "",
		].filter(Boolean);
		const scopeTag = segs.length ? `（${segs.join("；")}）` : "";
		const scope = this.plugin.settings.ignoreFolders.length ? "（已按忽略文件夹裁剪）" : "";
		const ft = this.chips.length ? ` · 另有 ${this.chips.length} 个筛选条件` : "";
		const pre = this.phraseOnly
			? "片段搜索 · "
			: this.titleOnly
				? "标题搜索 · "
				: "";
		const head = `${pre}正在搜索：`;
		const tail = `${scopeTag}${scope}${ft}`;
		this.explainEl.textContent = `${head}${body || "（无关键词）"}${tail}`;
		if (!this.translateEl) return;
		this.translateEl.empty();
		this.translateEl.createSpan({ cls: "vc-search-translate-head", text: head });
		if (body) {
			for (const t of toks) {
				if (t.rowId) {
					const s = this.translateEl.createSpan({
						cls: "vc-search-translate-seg",
						text: t.text,
						title: "点击定位到该条件行",
					});
					const id = t.rowId;
					s.addEventListener("click", () => this.flashRow(id));
				} else {
					this.translateEl.createSpan({ cls: "vc-search-translate-lit", text: t.text });
				}
			}
		} else {
			this.translateEl.createSpan({ cls: "vc-search-translate-lit", text: "（无关键词）" });
		}
		this.translateEl.createSpan({ cls: "vc-search-translate-tail", text: tail });
	}

	/** 交叉高亮：滚动到对应条件行并闪烁。 */
	private flashRow(id: string): void {
		const el = this.rowsEl.querySelector<HTMLElement>(`.vc-search-row[data-id="${id}"]`);
		if (!el) {
			new Notice("该条件所在的行已折叠或不在此层");
			return;
		}
		if (el.scrollIntoView) el.scrollIntoView({ block: "nearest" });
		el.addClass("is-flash");
		window.setTimeout(() => el.removeClass("is-flash"), 1200);
	}

	// ─────────────────────────── 后台自动补全 ───────────────────────────

	private suggestOpen(): boolean {
		return !!this.suggestEl && this.suggestEl.style.display !== "none" && this.suggestItems.length > 0;
	}

	/** 输入即匹配：搜索历史（↺）+ 收藏搜索式（★）。纯内存计算，不阻塞。 */
	private updateSuggest(): void {
		if (!this.suggestEl) return;
		const el = this.suggestEl;
		el.empty();
		this.suggestItems = [];
		this.suggestIdx = -1;
		const q = this.query.trim().toLowerCase();
		if (!q) {
			el.style.display = "none";
			return;
		}
		const hist = (this.plugin.settings.searchHistory ?? []).filter(
			(h) => h.text.toLowerCase().includes(q) && h.text.toLowerCase() !== q,
		);
		const saved = this.plugin.settings.savedSearches.filter(
			(s) => s.name.toLowerCase().includes(q) || s.query.toLowerCase().includes(q),
		);
		for (const h of hist.slice(0, 6)) this.suggestItems.push({ text: h.text });
		for (const s of saved.slice(0, 4)) this.suggestItems.push({ text: s.name, saved: s });
		if (!this.suggestItems.length) {
			el.style.display = "none";
			return;
		}
		el.style.display = "";
		this.suggestItems.forEach((it, i) => {
			const b = el.createEl("button", { cls: "vc-search-suggest-item" + (it.saved ? " is-saved" : "") });
			b.createSpan({ cls: "vc-search-suggest-kind", text: it.saved ? "★" : "↺" });
			b.createSpan({ cls: "vc-search-suggest-text", text: it.text });
			// mousedown + preventDefault：不让输入框失焦，保证能点到
			b.addEventListener("mousedown", (e) => {
				e.preventDefault();
				this.acceptSuggest(i);
			});
		});
	}

	private moveSuggest(d: number): void {
		const n = this.suggestItems.length;
		if (!n) return;
		this.suggestIdx = this.suggestIdx < 0 ? (d > 0 ? 0 : n - 1) : (this.suggestIdx + d + n) % n;
		const items = Array.from(this.suggestEl.querySelectorAll(".vc-search-suggest-item")) as HTMLElement[];
		items.forEach((el, i) => el.classList.toggle("is-active", i === this.suggestIdx));
	}

	/** 采用补全：历史 → 填入并搜索；收藏搜索式 → 完整恢复。 */
	private acceptSuggest(i = this.suggestIdx): void {
		const it = this.suggestItems[i < 0 ? 0 : i];
		if (!it) return;
		this.hideSuggest();
		if (it.saved) {
			this.restoreSaved(it.saved);
			return;
		}
		this.inputEl.value = it.text;
		this.query = it.text;
		this.updateClearBtn();
		this.syncTagsFromQuery();
		this.updateExplain();
		void this.run();
	}

	private hideSuggest(): void {
		if (!this.suggestEl) return;
		this.suggestEl.style.display = "none";
		this.suggestIdx = -1;
	}

	// ─────────────────────────── 筛选面板 ───────────────────────────

	/** 构建筛选面板（模块二：文件范围限制器，可折叠卡片，全局 AND）。 */
	private buildFilterPanel(): void {
		const p = this.filterPanelEl;
		p.empty();

		// 卡片头：标题 + 摘要 + 折叠开关
		const head = p.createDiv({ cls: "vc-search-cardhead" });
		head.createSpan({ cls: "vc-search-cardhead-title", text: "📁 文件范围（对所有条件生效）" });
		const sum = this.rangeSummary();
		head.createSpan({ cls: "vc-search-cardhead-sum", text: sum || "全部文件" });
		const tg = head.createEl("button", { cls: "vc-search-ghostbtn", text: this.filterCollapsed ? "展开" : "收起" });
		tg.title = "展开 / 收起文件范围设置";
		tg.addEventListener("click", () => {
			this.filterCollapsed = !this.filterCollapsed;
			this.buildFilterPanel();
		});
		if (this.filterCollapsed) return;

		this.buildFolderSection(p);
		this.buildDateSection(p, "dateCreated", "创建时间");
		this.buildDateSection(p, "dateModified", "修改时间");

		p.createDiv({ cls: "vc-search-panel-label", text: "更多条件（点击加入 / 再点取消）" });
		const presets = p.createDiv({ cls: "vc-search-presets" });
		for (const pre of presetList()) {
			const b = presets.createEl("button", { cls: "vc-search-preset", text: pre.label });
			b.title = pre.title;
			b.classList.toggle("is-on", this.chipExists(pre.kind, pre.value));
			b.addEventListener("click", () => {
				if (this.chipExists(pre.kind, pre.value)) {
					this.chips = this.chips.filter((c) => !(c.kind === pre.kind && c.value === pre.value));
				} else {
					this.chips.push({ id: newChipId(pre.kind), kind: pre.kind, value: pre.value });
				}
				this.afterFilterChange();
			});
		}

		p.createDiv({ cls: "vc-search-panel-label", text: "自定义（选择即可，免手打）" });
		const custom = p.createDiv({ cls: "vc-search-custom" });
		const sel = custom.createEl("select", { cls: "vc-search-kind" }) as HTMLSelectElement;
		for (const k of Object.keys(FILTER_KIND_LABEL) as FilterKind[]) {
			// 属性条件需要"属性名 + 判断方式"两列，单值输入框表达不了；
			// 它由频道视图的定义面板创建，这里不列出来（列了就是个半坏选项）。
			if (k === "prop") continue;
			sel.createEl("option", { value: k, text: FILTER_KIND_LABEL[k] });
		}
		const controlWrap = custom.createDiv({ cls: "vc-search-valuewrap" });
		const ok = custom.createEl("button", { cls: "vc-search-more", text: "添加" });

		const addChip = (kind: FilterKind, value: string) => {
			if (this.chipExists(kind, value)) {
				new Notice("该筛选已存在");
				return;
			}
			this.chips.push({ id: newChipId(kind), kind, value });
			this.afterFilterChange();
		};

		// 按筛选类型给出"零手打"控件：状态分段 / 评分滑杆 / 标签补全 / 文件夹树 / 日期选择器 + 相对预设
		let readValue: () => string = () => "";
		let isBoolKind = false;
		const buildControl = () => {
			controlWrap.empty();
			const kind = sel.value as FilterKind;
			isBoolKind = kind === "idle" || kind === "overdue";
			if (isBoolKind) {
				controlWrap.createSpan({ cls: "vc-search-hint", text: "（无需取值，直接点「添加」）" });
				readValue = () => "是";
				return;
			}
			if (kind === "status") {
				const seg = controlWrap.createDiv({ cls: "vc-search-seg" });
				let chosen = "";
				for (const s of ["未读", "在读", "已读"]) {
					const b = seg.createEl("button", { cls: "vc-search-seg-btn", text: s });
					b.addEventListener("click", () => {
						chosen = s;
						seg.querySelectorAll(".vc-search-seg-btn").forEach((e) => e.classList.remove("is-active"));
						b.classList.add("is-active");
					});
				}
				readValue = () => chosen;
				return;
			}
			if (kind === "rating" || kind === "progress") {
				const max = kind === "rating" ? 6 : 100;
				const def = kind === "rating" ? 5 : 50;
				const slider = controlWrap.createEl("input", { type: "range", cls: "vc-search-slider" });
				slider.min = "1"; slider.max = String(max); slider.value = String(def);
				const out = controlWrap.createSpan({ cls: "vc-search-sliderval", text: `≥${slider.value}` });
				slider.addEventListener("input", () => { out.textContent = `≥${slider.value}`; });
				readValue = () => `>=${slider.value}`;
				return;
			}
			if (kind === "tag") {
				const input = controlWrap.createEl("input", { type: "text", cls: "vc-search-value" });
				input.placeholder = "选择或输入标签（自动补全，点选即加入）";
				new TagInputSuggest(this.app, input, (t) => addChip("tag", t.replace(/^#/, "")));
				readValue = () => input.value.trim();
				return;
			}
			if (kind === "path") {
				const input = controlWrap.createEl("input", { type: "text", cls: "vc-search-value" });
				input.placeholder = "选择文件夹（自动补全）";
				new FolderInputSuggest(this.app, input, (f) => { input.value = f.path; }, false);
				readValue = () => input.value.trim();
				return;
			}
			if (
				kind === "dateCreated" || kind === "dateModified" ||
				kind === "dateStart" || kind === "dateDone"
			) {
				const op = controlWrap.createEl("select", { cls: "vc-search-op" });
				op.createEl("option", { value: ">=", text: "晚于等于" });
				op.createEl("option", { value: "<=", text: "早于等于" });
				op.createEl("option", { value: "~", text: "区间" });
				const d1 = controlWrap.createEl("input", { type: "date", cls: "vc-search-date" });
				const d2 = controlWrap.createEl("input", { type: "date", cls: "vc-search-date" });
				d2.style.display = "none";
				op.addEventListener("change", () => { d2.style.display = op.value === "~" ? "" : "none"; });
				const rel = controlWrap.createDiv({ cls: "vc-search-relpresets" });
				for (const pr of relativeDatePresets()) {
					const b = rel.createEl("button", { cls: "vc-search-preset", text: pr.label });
					b.addEventListener("click", () => {
						d1.value = pr.from; d2.value = pr.to; op.value = "~"; d2.style.display = "";
					});
				}
				readValue = () => {
					if (!d1.value) return "";
					if (op.value === "~") return `${d1.value}~${d2.value || d1.value}`;
					return `${op.value}${d1.value}`;
				};
				return;
			}
			// 兜底：自由文本
			const input = controlWrap.createEl("input", { type: "text", cls: "vc-search-value" });
			input.placeholder = "取值（如 >=4 / 读书）";
			readValue = () => input.value.trim();
		};
		sel.addEventListener("change", buildControl);
		buildControl();

		const add = () => {
			const kind = sel.value as FilterKind;
			const value = isBoolKind ? "是" : readValue();
			if (!value) {
				new Notice("请选择筛选取值");
				return;
			}
			addChip(kind, value);
		};
		ok.addEventListener("click", add);
	}

	/** 模块二摘要（折叠态时显示）：文件夹数 + 创建/修改时间。 */
	private rangeSummary(): string {
		const folders = this.chips.filter((c) => c.kind === "path");
		const created = this.chips.find((c) => c.kind === "dateCreated");
		const modified = this.chips.find((c) => c.kind === "dateModified");
		const parts: string[] = [];
		if (folders.length) parts.push(`${folders.length} 个文件夹`);
		if (created) parts.push(`创建 ${created.value}`);
		if (modified) parts.push(`修改 ${modified.value}`);
		return parts.join(" · ");
	}

	/** 模块二 · 文件夹范围（可多次添加，任一命中）。 */
	private buildFolderSection(p: HTMLElement): void {
		p.createDiv({ cls: "vc-search-panel-label", text: "文件夹范围（可多次添加，任一命中）" });
		const input = p.createEl("input", { type: "text", cls: "vc-search-value" });
		input.placeholder = "选择文件夹（自动补全，选完即加入）";
		new FolderInputSuggest(this.app, input, (f) => {
			if (this.chipExists("path", f.path)) {
				new Notice("该文件夹已在范围中");
				return;
			}
			this.chips.push({ id: newChipId("path"), kind: "path", value: f.path, or: true });
			this.afterFilterChange();
		});
		const list = p.createDiv({ cls: "vc-search-folders" });
		for (const c of this.chips.filter((x) => x.kind === "path")) {
			const missing = !this.pathExists(c.value);
			const chip = list.createSpan({
				cls: "vc-search-folderchip" + (c.or && !missing ? " is-or" : "") + (missing ? " is-missing" : ""),
			});
			if (missing) {
				chip.createSpan({ cls: "vc-search-folderchip-warn", text: "⚠", title: "该文件夹已不存在" });
			}
			chip.createSpan({ cls: "vc-search-folderchip-text", text: c.value || "/" });
			const x = chip.createSpan({ cls: "vc-search-kwchip-x", text: "✕" });
			x.title = "移除该文件夹";
			x.addEventListener("click", () => {
				this.chips = this.chips.filter((y) => y.id !== c.id);
				this.afterFilterChange();
			});
		}
	}

	/** 模块二 · 时间区间（起~止）+ 快捷胶囊。 */
	private buildDateSection(p: HTMLElement, kind: FilterKind, label: string): void {
		p.createDiv({ cls: "vc-search-panel-label", text: label });
		const row = p.createDiv({ cls: "vc-search-daterow" });
		const d1 = row.createEl("input", { type: "date", cls: "vc-search-date" });
		row.createSpan({ cls: "vc-search-hint", text: "~" });
		const d2 = row.createEl("input", { type: "date", cls: "vc-search-date" });
		const add = row.createEl("button", { cls: "vc-search-more", text: "添加" });
		add.title = "把该时间区间加入筛选";
		add.addEventListener("click", () => {
			if (!d1.value && !d2.value) {
				new Notice("请选择日期");
				return;
			}
			const value = d1.value && d2.value ? `${d1.value}~${d2.value}` : `>=${d1.value || d2.value}`;
			this.chips = this.chips.filter((c) => c.kind !== kind);
			this.chips.push({ id: newChipId(kind), kind, value });
			this.afterFilterChange();
		});
		const rel = p.createDiv({ cls: "vc-search-relpresets" });
		for (const pr of relativeDatePresets()) {
			const b = rel.createEl("button", { cls: "vc-search-preset", text: pr.label });
			b.title = `${label}：${pr.from} ~ ${pr.to}`;
			b.addEventListener("click", () => {
				d1.value = pr.from;
				d2.value = pr.to;
			});
		}
		for (const c of this.chips.filter((x) => x.kind === kind)) {
			const chip = rel.createSpan({ cls: "vc-search-folderchip" });
			chip.createSpan({ cls: "vc-search-folderchip-text", text: c.value });
			const x = chip.createSpan({ cls: "vc-search-kwchip-x", text: "✕" });
			x.title = "移除该时间条件";
			x.addEventListener("click", () => {
				this.chips = this.chips.filter((y) => y.id !== c.id);
				this.afterFilterChange();
			});
		}
	}

	private chipExists(kind: FilterKind, value: string): boolean {
		return this.chips.some((c) => c.kind === kind && c.value === value && !c.negate && !c.or);
	}

	/** 筛选变化后的统一收尾：徽标 / chip / 预设态 / 含义 / 重搜。 */
	private afterFilterChange(): void {
		this.updateBadges();
		this.renderChips();
		this.buildFilterPanel(); // 刷新预设按钮的 is-on
		this.updateExplain();
		void this.run();
	}

	// ─────────────────────────── 模块一：条件行树（词 → 逻辑 → 组） ───────────────────────────

	/** 由搜索框文本同步行树：文本生成的行跟着文本走；用户手动改过的行永远保留。 */
	private syncTagsFromQuery(): void {
		const parsed = parseQueryTokens(this.currentTerms());
		// 规则细节（含 2026-11-16 修的两个 bug）见 `core/query-sync.ts` 的文件头
		this.rows = syncRowsWithQuery(cloneRows(this.rows), parsed, (text) => newRow("leaf", text, this.defaultConnector));
		this.renderTags();
		this.renderRows();
		this.updateBadges();
	}

	/** 由行树生成表达式（组 → 子层，替代括号；组内逻辑由 innerOr 统一决定）。 */
	private buildExpr(): ExprLevel {
		const toLevel = (rs: ExprRow[], innerOr: boolean): ExprLevel => ({
			items: rs.map((r, i) => {
				const conn: ExprConnector = i === 0 ? "and" : innerOr ? "or" : r.connector;
				return item(
					r.kind === "leaf" ? leaf(r.text, r.phrase) : group(toLevel(r.children, r.innerOr)),
					conn,
					r.not,
				);
			}),
		});
		return toLevel(this.rows, false);
	}

	/** 由旧数据（搜索框词 + any + none）还原行树。 */
	private rowsFromFlat(tokens: string[], any: string[], none: string[]): ExprRow[] {
		const out: ExprRow[] = [];
		for (const t of tokens) out.push(newRow("leaf", t, "and"));
		for (const t of any) out.push(newRow("leaf", t, "or"));
		for (const t of none) {
			const r = newRow("leaf", t, "and");
			r.not = true;
			out.push(r);
		}
		return out;
	}

	/** 全部叶子文本（用于高亮 / 标题匹配 / 复制）。 */
	private kwTexts(): string[] {
		return flattenLeaves(this.rows).map((r) => r.text);
	}

	/**
	 * 作用域内判定：全文直接求值；行/段/章节则"某一窗口内成立"即可。
	 * 其中「非」恒为**整篇排除**：否定条件在整篇正文上求值（整篇出现即整篇剔除），
	 * 不随窗口缩小——否则"排除词在别的段落出现"会让笔记重新命中，与用户直觉相反。
	 */
	private exprMatches(content: string, expr: ExprLevel): boolean {
		if (isEmptyLevel(expr)) return true;
		const needsFold = collectLeaves(expr).some((l) => /[A-Za-z]/.test(l.text));
		const foldLeaf = (l: ExprLeaf) => (/[A-Za-z]/.test(l.text) ? l.text.toLowerCase() : l.text);
		// 「非」专用判定器：整篇口径。
		const whole = needsFold ? content.toLowerCase() : content;
		const matchWhole = (l: ExprLeaf) => whole.includes(foldLeaf(l));
		const evalIn = (text: string): boolean => {
			const t = needsFold ? text.toLowerCase() : text;
			return evaluateLevel(expr, (l) => t.includes(foldLeaf(l)), matchWhole);
		};
		if (this.mode === "all") return evalIn(content);
		const windows =
			this.mode === "line" ? content.split("\n") :
			this.mode === "section" ? toSections(content) :
			toBlocks(content);
		// 空窗口（空行 / 空白段）不参与判定：否则「全段」会因永远存在空窗口而不可能成立
		const usable = windows.filter((w) => w.trim().length > 0);
		if (!usable.length) return false;
		return this.fullScope ? usable.every((w) => evalIn(w)) : usable.some((w) => evalIn(w));
	}

	/** 渲染常驻分词标签区（扁平展示所有叶子词）。 */
	private renderTags(): void {
		const area = this.tagAreaEl;
		area.empty();
		const leaves = flattenLeaves(this.rows);
		if (!leaves.length) {
			area.createSpan({ cls: "vc-search-tags-hint", text: "输入后在此切词；点标签可赋「且 / 或 / 非」" });
			return;
		}
		// 工具行：多选 / 默认逻辑 / 合并
		const head = area.createDiv({ cls: "vc-search-tags-head" });
		const multi = head.createEl("button", {
			cls: "vc-search-ghostbtn" + (this.tagMulti ? " is-active" : ""),
			text: this.tagMulti ? "退出多选" : "多选",
		});
		multi.title = "进入多选后勾选相邻标签，可「合并为词组」（强制短语搜索）";
		multi.addEventListener("click", () => {
			this.tagMulti = !this.tagMulti;
			this.multiSel.clear();
			this.renderTags();
		});
		const def = head.createEl("button", {
			cls: "vc-search-ghostbtn",
			text: `新词默认：${this.defaultConnector === "and" ? "且" : "或"}`,
		});
		def.title = "点击切换新词的默认连接符";
		def.addEventListener("click", () => {
			this.defaultConnector = this.defaultConnector === "and" ? "or" : "and";
			this.renderTags();
		});
		if (this.tagMulti && this.multiSel.size >= 2) {
			const merge = head.createEl("button", { cls: "vc-search-more", text: "合并为词组" });
			merge.title = "把勾选的同一层相邻标签合并成一个强制短语";
			merge.addEventListener("click", () => this.mergeSelectedTags());
		}

		const row = area.createDiv({ cls: "vc-search-tagrow" });
		for (const t of leaves) {
			const op = t.not ? "非" : t.connector === "or" ? "或" : "且";
			const chip = row.createSpan({ cls: "vc-search-tag" + this.rowClass(t) });
			chip.setAttribute("role", "button");
			chip.tabIndex = 0;
			chip.setAttribute("aria-label", `条件「${t.text}」，逻辑：${op}${t.phrase ? "（短语）" : ""}`);
			if (this.selectedRowId === t.id) chip.classList.add("is-selected");
			if (this.tagMulti && this.multiSel.has(t.id)) chip.classList.add("is-checked");
			chip.title = t.text;
			if (t.phrase) chip.createSpan({ cls: "vc-search-tag-lock", text: "🔒" });
			chip.createSpan({ cls: "vc-search-tag-text", text: t.text });
			const opEl = chip.createSpan({ cls: "vc-search-tag-op", text: op });
			// 2026-10-25 用户反馈「只有且和或没有否」：非其实藏在「点标签 → 贴底动作条」里，
			// 发现性太差。把逻辑字本身做成可点 —— 且 → 或 → 非 循环，原地可见（非 = 整篇排除）。
			opEl.title = "点这里切换逻辑：且 → 或 → 非（非 = 整篇排除含该词的笔记）";
			opEl.setAttribute("role", "button");
			opEl.tabIndex = 0;
			const cycleLogic = (e: Event) => {
				e.stopPropagation();
				if (t.not) this.setRowLogic(t.id, { connector: "and", not: false });
				else if (t.connector === "or") this.setRowLogic(t.id, { not: true });
				else this.setRowLogic(t.id, { connector: "or", not: false });
			};
			opEl.addEventListener("click", cycleLogic);
			opEl.addEventListener("keydown", (e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					cycleLogic(e);
				}
			});
			longPress(chip, () => new Notice(`完整文本：${t.text}`));
			const activate = () => {
				if (this.tagMulti) {
					if (this.multiSel.has(t.id)) this.multiSel.delete(t.id);
					else this.multiSel.add(t.id);
					this.renderTags();
					if (this.overflowEl?.style.display !== "none") this.renderOverflow();
					return;
				}
				this.selectedRowId = this.selectedRowId === t.id ? null : t.id;
				this.inputEl.blur(); // 收起软键盘，避免遮挡贴底栏
				this.renderTags();
				this.renderTagActions();
			};
			chip.addEventListener("click", activate);
			chip.addEventListener("keydown", (e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					activate();
				}
			});
		}
	}

	private rowClass(r: ExprRow): string {
		if (r.not) return " is-not";
		return r.connector === "or" ? " is-or" : " is-and";
	}

	// ── 撤销 ──

	private pushUndo(): void {
		this.undoStack.push(cloneRows(this.rows));
		if (this.undoStack.length > 50) this.undoStack.shift();
	}

	private undo(): void {
		const prev = this.undoStack.pop();
		if (!prev) {
			new Notice("没有可撤销的操作");
			return;
		}
		this.rows = prev;
		this.hideSnack();
		this.afterTagChange();
	}

	private showSnack(msg: string, onUndo: () => void): void {
		this.snackEl.empty();
		this.snackEl.style.display = "";
		this.snackEl.createSpan({ cls: "vc-search-snack-msg", text: msg });
		const b = this.snackEl.createEl("button", { cls: "vc-search-snack-undo", text: "撤销" });
		b.addEventListener("click", () => onUndo());
		if (this.snackTimer) window.clearTimeout(this.snackTimer);
		this.snackTimer = window.setTimeout(() => this.hideSnack(), 6000);
	}

	private hideSnack(): void {
		this.snackEl.style.display = "none";
	}

	/** 勾选的同一层相邻叶子 → 合并为一个短语标签。 */
	private mergeSelectedTags(): void {
		const ids = Array.from(this.multiSel);
		if (ids.length < 2) return;
		const parent = findParent(this.rows, ids[0]);
		if (!parent) return;
		const idxs = ids.map((id) => parent.list.findIndex((r) => r.id === id));
		if (idxs.some((i) => i < 0)) {
			new Notice("只能合并同一层级的标签");
			return;
		}
		idxs.sort((a, b) => a - b);
		for (let i = 1; i < idxs.length; i++) {
			if (idxs[i] !== idxs[i - 1] + 1) {
				new Notice("只能合并相邻的标签");
				return;
			}
		}
		this.pushUndo();
		const picked = idxs.map((i) => parent.list[i]);
		const merged = newRow("leaf", picked.map((r) => r.text).join(" "), picked[0].connector);
		merged.not = picked.some((r) => r.not);
		merged.phrase = true;
		parent.list.splice(idxs[0], idxs.length, merged);
		this.multiSel.clear();
		this.tagMulti = false;
		this.selectedRowId = merged.id;
		this.afterTagChange();
	}

	/** 标签被点选后的动作条：设「且 / 或 / 非」/ 取消短语 / 删除。 */
	private renderTagActions(): void {
		const bar = this.tagActionEl;
		bar.empty();
		const loc = this.selectedRowId ? findParent(this.rows, this.selectedRowId) : null;
		const t = loc ? loc.list[loc.index] : undefined;
		if (!t || t.kind !== "leaf") {
			bar.style.display = "none";
			return;
		}
		bar.style.display = "";
		bar.createSpan({
			cls: "vc-search-tagactions-label",
			text: t.text.length > 12 ? `${t.text.slice(0, 12)}…` : t.text,
		});
		const mk = (label: string, on: boolean, fn: () => void, title: string) => {
			const b = bar.createEl("button", { cls: "vc-search-ghostbtn" + (on ? " is-active" : ""), text: label });
			b.title = title;
			b.addEventListener("click", fn);
		};
		mk("设为且", !t.not && t.connector === "and", () => this.setRowLogic(t.id, { connector: "and", not: false }), "该条件与其它条件同时满足");
		mk("设为或", !t.not && t.connector === "or", () => this.setRowLogic(t.id, { connector: "or", not: false }), "该条件与其它条件任一满足");
		mk("设为非", t.not, () => this.setRowLogic(t.id, { not: true }), "排除该条件");
		if (t.phrase) mk("取消短语", false, () => this.setRowPhrase(t.id, false), "拆回普通关键词");
		mk("删除", false, () => this.deleteRow(t.id), "移除该条件");
	}

	/** 「⋯」溢出菜单：收纳二级控件（移动端用，桌面这些控件本来就可见）。 */
	private renderOverflow(): void {
		const box = this.overflowEl;
		box.empty();
		const mk = (label: string, title: string, fn: () => void, on = false) => {
			const b = box.createEl("button", {
				cls: "vc-search-overflow-item" + (on ? " is-active" : ""),
				text: label,
			});
			b.title = title;
			b.addEventListener("click", fn);
		};
		if (this.multiSel.size >= 2) {
			mk("合并为词组", "把勾选的相邻标签合并成强制短语", () => {
				this.mergeSelectedTags();
				this.renderOverflow();
			});
		}
		if (this.rowSel.size >= 2) {
			mk("合并为组", "把勾选的相邻条件放进一个组（组内默认 OR）", () => {
				this.mergeRowsIntoGroup();
				this.renderOverflow();
			});
		}
		mk(
			this.tagMulti ? "退出多选（词组）" : "多选（词组）",
			"勾选相邻标签，用于合并为词组",
			() => {
				this.tagMulti = !this.tagMulti;
				this.multiSel.clear();
				this.renderTags();
				this.renderOverflow();
			},
			this.tagMulti,
		);
		mk(
			this.rowMulti ? "退出多选（行）" : "多选行（组）",
			"勾选相邻条件，用于合并为组",
			() => {
				this.rowMulti = !this.rowMulti;
				this.rowSel.clear();
				this.renderRows();
				this.renderOverflow();
			},
			this.rowMulti,
		);
		mk(
			`新词默认：${this.defaultConnector === "and" ? "且" : "或"}`,
			"切换新词的默认连接符",
			() => {
				this.defaultConnector = this.defaultConnector === "and" ? "or" : "and";
				this.renderTags();
				this.renderOverflow();
			},
		);
		// ── 排序（2026-10-25 用户需求：相关性 / 最近修改 / 创建时间）──
		const sortItems: Array<["rel" | "mtime" | "ctime", string, string]> = [
			["rel", "↕ 排序：相关性", "按匹配度排序（BM25：词频 + 词稀有度 + 长度归一化 + 标题加权），最可能是你要找的排最前；评价置顶/收藏仍优先"],
			["mtime", "↕ 排序：最近修改", "按笔记修改时间新 → 旧"],
			["ctime", "↕ 排序：创建时间", "按笔记创建时间新 → 旧"],
		];
		for (const [v, label, title] of sortItems) {
			mk(
				label,
				title,
				() => {
					this.sortBy = v;
					this.selectedIndex = -1;
					// 排序重排 matches → 重复组的展开下标失效，清空后全部回到折叠态
					this.expandedDupGroups.clear();
					this.renderResults(this.kwTexts());
					this.renderOverflow();
				},
				this.sortBy === v,
			);
		}
		// 「展开 / 收起全部段落」已于 2026-12-02 移到按钮行做两颗纯图标（见 renderToolbar），
		// 这里不再留一份，避免同一动作两个入口。
		mk("片段清单", "保存 / 重跑待查片段（找重复片段用）", () => {
			this.togglePanel(this.phrasePanelEl, this.phraseListBtn);
			this.renderOverflow();
		});
		mk("重建搜索缓存", "清空并重新生成本地搜索缓存（首次会慢，之后搜索很快）", () => {
			void (async () => {
				new Notice("正在重建搜索缓存…");
				await clearSearchCache(this.app.vault.adapter);
				sharedCache.clear();
				this.cacheLoaded = false;
				await this.warmUp();
				new Notice("搜索缓存已重建");
			})();
		});
		mk("☆ 收藏此搜索", "把当前条件存为命名搜索式", () => void this.saveCurrentSearch());
		mk(
			this.favOnly ? "★ 取消仅看收藏" : "★ 仅看收藏",
			"只显示已星标收藏的笔记",
			() => {
				void this.toggleFavOnly();
				this.renderOverflow();
			},
			this.favOnly,
		);
		// 2026-10-06：按评价重排。反馈是**惰性生效**的 —— 打完分不立刻重排，
		// 否则下面的内容会往上跳、正在看的那条可能跑掉（用户拍板"不实时重排"）。
		// 一条评价都没有时不显示：给了个点不动的按钮只会让人以为坏了。
		if (this.feedbackList.length) {
			mk(
				"↕ 按评价重排",
				"按置顶 / 收藏 / 相关 / 稍后处理的评价重排当前结果（不相关沉底）",
				() => this.reorderByFeedback(),
			);
		}
	}

	/**
	 * 按评价重排当前结果（用户点「↕ 按评价重排」时触发）。
	 *
	 * 为什么要单独一个按钮而不是打高分就重排：实时重排会让下方内容整体上移，
	 * 正在看的那条可能滑出视野 —— 2026-10-06 用户明确选了这个方案。
	 *
	 * 滚动锚点：先记下「视口顶部那条可见卡片」的**路径 + 它距容器顶部的像素**，
	 * 重排重渲染后按路径找回该卡片，把差值补回 scrollTop ——
	 * 视口里的内容保持原位不动，只有它上下的条目在流动。
	 */
	private reorderByFeedback(): void {
		if (!this.matches.length) return;
		const scroller = this.containerEl?.querySelector(".view-content") as HTMLElement | null;
		const anchor = scroller ? this.captureScrollAnchor(scroller) : null;
		this.sortMatchesByFeedback();
		this.renderResults(this.currentDisplayTerms());
		if (scroller && anchor) this.restoreScrollAnchor(scroller, anchor);
		new Notice("已按评价重排");
	}

	/** 滚动锚点快照：视口内第一条可见卡片的路径 + 它相对容器顶部的偏移。 */
	private captureScrollAnchor(scroller: HTMLElement): { path: string; delta: number } | null {
		const top = scroller.scrollTop;
		const box = scroller.getBoundingClientRect();
		const cards = scroller.querySelectorAll<HTMLElement>(".vc-search-hit-card");
		for (const c of cards) {
			const r = c.getBoundingClientRect();
			if (r.bottom < box.top) continue; // 完全在视口上方
			const path = c.dataset.path;
			if (!path) continue;
			return { path, delta: r.top - box.top };
		}
		return null;
	}

	/** 按路径找回锚点卡片并把偏移补回 scrollTop。 */
	private restoreScrollAnchor(
		scroller: HTMLElement,
		anchor: { path: string; delta: number },
	): void {
		const target = Array.from(
			scroller.querySelectorAll<HTMLElement>(".vc-search-hit-card"),
		).find((c) => c.dataset.path === anchor.path);
		if (!target) return; // 折叠状态变了导致锚点卡片不在了 → 保持原 scrollTop
		const box = scroller.getBoundingClientRect();
		const nowDelta = target.getBoundingClientRect().top - box.top;
		scroller.scrollTop += nowDelta - anchor.delta;
	}

	/** 当前用于展示的关键词（重排后重渲染需要，命中高亮要用）。 */
	private currentDisplayTerms(): string[] {
		const phrase = this.query.replace(/[\r\n\t]+/g, " ").trim();
		return this.phraseOnly && phrase ? [phrase] : this.kwTexts();
	}

	/** 切换「仅看收藏」。 */
	private toggleFavOnly(): void {
		this.favOnly = !this.favOnly;
		this.favOnlyBtn.classList.toggle("is-active", this.favOnly);
		this.updateBadges();
		if (this.favOnly && !this.query.trim() && !this.chips.length) {
			new Notice("先输入关键词或加筛选条件，再「仅看收藏」可按收藏范围检索");
			return;
		}
		void this.run();
	}

	private setRowLogic(id: string, patch: { connector?: ExprConnector; not?: boolean }): void {
		const loc = findParent(this.rows, id);
		if (!loc) return;
		const r = loc.list[loc.index];
		this.pushUndo();
		if (patch.connector) {
			r.connector = patch.connector;
			r.fromQuery = false; // 用户手动定了连接符 → 这行以后不再跟着输入框变
		}
		if (patch.not !== undefined) {
			r.not = patch.not;
			r.fromQuery = false; // 手动勾「否」优先级高于输入框里的 `否xx`
			if (patch.not) r.connector = "and";
		}
		this.afterTagChange();
	}

	private setRowPhrase(id: string, phrase: boolean): void {
		const loc = findParent(this.rows, id);
		if (!loc) return;
		this.pushUndo();
		loc.list[loc.index].phrase = phrase;
		loc.list[loc.index].fromQuery = false; // 手动设「短语」= 接管这一行
		this.afterTagChange();
	}

	private deleteRow(id: string): void {
		const parent = findParent(this.rows, id);
		if (!parent) return;
		this.pushUndo();
		parent.list.splice(parent.index, 1);
		if (parent.list.length) parent.list[0].connector = "and";
		if (this.selectedRowId === id) {
			this.selectedRowId = null;
			this.tagActionEl.style.display = "none";
		}
		this.showSnack("已删除条件", () => this.undo());
		this.afterTagChange();
	}

	private moveRow(id: string, dir: -1 | 1): void {
		const parent = findParent(this.rows, id);
		if (!parent) return;
		const j = parent.index + dir;
		if (j < 0 || j >= parent.list.length) return;
		this.pushUndo();
		const tmp = parent.list[parent.index];
		parent.list[parent.index] = parent.list[j];
		parent.list[j] = tmp;
		parent.list[0].connector = "and";
		this.afterTagChange();
	}

	/** 勾选的同一层相邻条件 → 合并为一个组（默认组内 OR）。 */
	private mergeRowsIntoGroup(): void {
		const ids = Array.from(this.rowSel);
		if (ids.length < 2) return;
		const parent = findParent(this.rows, ids[0]);
		if (!parent) return;
		const idxs = ids.map((id) => parent.list.findIndex((r) => r.id === id));
		if (idxs.some((i) => i < 0)) {
			new Notice("只能合并同一层级的条件");
			return;
		}
		idxs.sort((a, b) => a - b);
		for (let i = 1; i < idxs.length; i++) {
			if (idxs[i] !== idxs[i - 1] + 1) {
				new Notice("请选择相邻的条件再合并为组");
				return;
			}
		}
		this.pushUndo();
		const picked = idxs.map((i) => parent.list[i]);
		const g = newRow("group", "", picked[0].connector);
		picked.forEach((r, i) => {
			if (i === 0) r.connector = "and";
		});
		g.children = picked;
		g.innerOr = true;
		parent.list.splice(idxs[0], idxs.length, g);
		this.rowSel.clear();
		this.rowMulti = false;
		this.selectedRowId = g.id;
		this.showSnack("已合并为组", () => this.undo());
		this.afterTagChange();
	}

	/** 取消组：把组的子行摊平回上一层。 */
	private ungroupRow(id: string): void {
		const parent = findParent(this.rows, id);
		if (!parent) return;
		const r = parent.list[parent.index];
		if (r.kind !== "group") return;
		this.pushUndo();
		const kids = r.children;
		if (kids.length) kids[0].connector = r.connector;
		parent.list.splice(parent.index, 1, ...kids);
		this.selectedRowId = null;
		this.showSnack("已取消组", () => this.undo());
		this.afterTagChange();
	}

	/** 渲染条件行（模块一）：递归展示组与缩进；支持多选行「合并为组」。 */
	private renderRows(): void {
		const box = this.rowsEl;
		box.empty();
		if (!this.rows.length) {
			box.createSpan({ cls: "vc-search-rows-empty", text: "（无关键词条件）" });
			return;
		}
		const head = box.createDiv({ cls: "vc-search-rows-head" });
		const m = head.createEl("button", {
			cls: "vc-search-ghostbtn" + (this.rowMulti ? " is-active" : ""),
			text: this.rowMulti ? "退出多选" : "多选行",
		});
		m.title = "进入多选后勾选相邻条件，可「合并为组」（替代手打括号）";
		m.addEventListener("click", () => {
			this.rowMulti = !this.rowMulti;
			this.rowSel.clear();
			this.renderRows();
		});
		if (this.rowMulti && this.rowSel.size >= 2) {
			const mg = head.createEl("button", { cls: "vc-search-more", text: "合并为组" });
			mg.title = "把勾选的相邻条件放进一个组（默认组内 OR）→ (A 或 B) 且 C";
			mg.addEventListener("click", () => this.mergeRowsIntoGroup());
		}

		const renderLevel = (rs: ExprRow[], depth: number) => {
			rs.forEach((r, i) => {
				const row = box.createDiv({ cls: "vc-search-row" + this.rowClass(r) });
				row.dataset.id = r.id;
				row.setAttribute("role", "group");
				row.setAttribute("aria-label", r.kind === "leaf" ? `条件：${r.text}` : "条件组");
				if (depth) {
					row.addClass("is-nested");
					row.style.marginLeft = `${depth * 14}px`;
				}
				if (this.rowMulti) {
					const cb = row.createEl("button", {
						cls: "vc-search-row-check" + (this.rowSel.has(r.id) ? " is-on" : ""),
						text: this.rowSel.has(r.id) ? "☑" : "☐",
					});
					cb.addEventListener("click", () => {
						if (this.rowSel.has(r.id)) this.rowSel.delete(r.id);
						else this.rowSel.add(r.id);
						this.renderRows();
						if (this.overflowEl?.style.display !== "none") this.renderOverflow();
					});
				}
				row.createSpan({ cls: "vc-search-row-bar" });
				if (depth === 0) {
					const conn = row.createEl("select", { cls: "vc-search-row-conn" });
					conn.setAttribute("aria-label", "逻辑连接符（且 / 或 / 非）");
					conn.createEl("option", { value: "and", text: i === 0 ? "—" : "且" });
					conn.createEl("option", { value: "or", text: i === 0 ? "—" : "或" });
					conn.createEl("option", { value: "not", text: "非" });
					conn.value = r.not ? "not" : r.connector;
					conn.addEventListener("change", () => {
						const v = conn.value;
						if (v === "not") this.setRowLogic(r.id, { not: true });
						else if (v === "or") this.setRowLogic(r.id, { connector: "or", not: false });
						else this.setRowLogic(r.id, { connector: "and", not: false });
					});
				}
				if (r.kind === "group") {
					const tg = row.createEl("button", { cls: "vc-search-row-grouptoggle", text: r.collapsed ? "▶" : "▼" });
					tg.title = "展开 / 收起组";
					tg.addEventListener("click", () => {
						r.collapsed = !r.collapsed;
						this.renderRows();
					});
					const label = row.createEl("span", {
						cls: "vc-search-row-text",
						text: `组（组内${r.innerOr ? "或" : "且"}）`,
					});
					label.setAttribute("role", "button");
					label.tabIndex = 0;
					label.setAttribute("aria-label", `条件组，组内逻辑：${r.innerOr ? "或" : "且"}，点击切换`);
					label.title = "组 = 替代括号；点它切换组内逻辑";
					const flipInner = () => {
						this.pushUndo();
						r.innerOr = !r.innerOr;
						this.afterTagChange();
					};
					label.addEventListener("click", flipInner);
					label.addEventListener("keydown", (e) => {
						if (e.key === "Enter" || e.key === " ") {
							e.preventDefault();
							flipInner();
						}
					});
					const ug = row.createEl("button", { cls: "vc-search-row-btn", text: "取消组" });
					ug.title = "把组内条件摊平回上一层";
					ug.addEventListener("click", () => this.ungroupRow(r.id));
				} else {
					const text = row.createEl("span", {
						cls: "vc-search-row-text",
						text: (r.phrase ? "🔒 " : "") + r.text,
						title: r.text,
					});
					text.setAttribute("role", "button");
					text.tabIndex = 0;
					text.setAttribute("aria-label", `条件「${r.text}」，点击赋逻辑`);
					longPress(text, () => new Notice(`完整文本：${r.text}`));
					const pick = () => {
						this.selectedRowId = r.id;
						this.inputEl.blur();
						this.renderTags();
						this.renderTagActions();
					};
					text.addEventListener("click", pick);
					text.addEventListener("keydown", (e) => {
						if (e.key === "Enter" || e.key === " ") {
							e.preventDefault();
							pick();
						}
					});
				}
				const up = row.createEl("button", { cls: "vc-search-row-btn", text: "↑" });
				up.title = "上移";
				up.addEventListener("click", () => this.moveRow(r.id, -1));
				const dn = row.createEl("button", { cls: "vc-search-row-btn", text: "↓" });
				dn.title = "下移";
				dn.addEventListener("click", () => this.moveRow(r.id, 1));
				const del = row.createEl("button", { cls: "vc-search-row-btn", text: "✕" });
				del.title = "删除该条件";
				del.addEventListener("click", () => this.deleteRow(r.id));
				if (r.kind === "group" && !r.collapsed && r.children.length) renderLevel(r.children, depth + 1);
			});
		};
		renderLevel(this.rows, 0);
	}

	/** 标签 / 条件变化后的统一收尾：标签 / 行 / 徽标 / 含义 / 重搜。 */
	private afterTagChange(): void {
		this.renderTags();
		this.renderRows();
		this.updateBadges();
		this.updateExplain();
		void this.run();
	}

	/** 渲染 chip 列表（每条带 排除 / 或 / 删除）；有 chip 时附带「清除全部」。 */
	private renderChips(): void {
		this.chipEl.empty();
		if (!this.chips.length) {
			this.chipEl.createSpan({
				cls: "vc-search-chiphint",
				text: "（未加筛选条件；多条筛选默认「全部满足」）",
			});
			return;
		}
		for (const c of this.chips) {
			const el = this.chipEl.createDiv({
				cls: "vc-search-chip" + (c.negate ? " is-negate" : "") + (c.or ? " is-or" : ""),
			});
			el.createSpan({ cls: "vc-search-chip-text", text: describeChip(c), title: describeChip(c) });

			const neg = el.createEl("button", {
				cls: "vc-search-chip-btn",
				text: c.negate ? "取消排除" : "排除",
			});
			neg.title = "排除：命中该条件的笔记会被剔除（永远按「且」剔除，不参与「或」）";
			neg.addEventListener("click", () => {
				c.negate = !c.negate;
				if (c.negate) c.or = false;
				this.afterFilterChange();
			});

			const or = el.createEl("button", {
				cls: "vc-search-chip-btn",
				text: c.or ? "取消或" : "或",
			});
			or.title = "放进「任一满足」组：同组内满足任意一条即可";
			or.addEventListener("click", () => {
				c.or = !c.or;
				if (c.or) c.negate = false;
				this.afterFilterChange();
			});

			const del = el.createEl("button", { cls: "vc-search-chip-btn", text: "✕" });
			del.title = "删除该条件";
			del.addEventListener("click", () => {
				this.chips = this.chips.filter((x) => x.id !== c.id);
				this.afterFilterChange();
			});
		}

		const clear = this.chipEl.createEl("button", { cls: "vc-search-chipclear", text: "清除全部" });
		clear.title = "清空全部筛选条件";
		clear.addEventListener("click", () => {
			this.chips = [];
			this.afterFilterChange();
		});
	}

	/**
	 * ★ 筛选在**读盘之前**生效。
	 * 读盘是唯一瓶颈（实测 24251ms，匹配仅 64ms），先裁文件可让读盘耗时成比例下降。
	 */
	private applyFilters(files: TFile[]): TFile[] {
		if (!this.chips.length) return files;
		// 2026-10-06：反馈类筛选（本次判为相关 / 不相关）**不参与** passesFilters ——
		// 它查的是 settings.searchFeedback 而不是文档元数据，核心筛选器不认这个 kind。
		// 这里先行分流，再把剩下的元数据 chip 交给核心筛选器（保持「先筛后读」不变）。
		const isFb = (k: string) => k === "related" || k === "unrelated";
		const fbChips = this.chips.filter((c) => isFb(c.kind));
		const metaChips = this.chips.filter((c) => !isFb(c.kind));

		let pool = files;
		if (fbChips.length) {
			const qh = this.currentQueryHash();
			const relatedSet = new Set(
				this.feedbackList
					.filter((f) => f.verdict === "related" && f.queryHash === qh)
					.map((f) => f.path),
			);
			const unrelSet = new Set(
				this.feedbackList
					.filter((f) => f.verdict === "unrelated" && f.queryHash === qh)
					.map((f) => f.path),
			);
			pool = pool.filter((f) => {
				for (const c of fbChips) {
					const hit =
						c.kind === "related" ? relatedSet.has(f.path) : unrelSet.has(f.path);
					// 正向 = 命中才留；⊘ 排除 = 命中就剔
					if (c.negate ? hit : !hit) return false;
				}
				return true;
			});
		}
		if (!metaChips.length) return pool;
		const now = Date.now();
		// 属性条件只取 chips 里出现过的键，绝不整份拷 frontmatter（否则每个文件一份，内存翻倍）。
		const propNames = collectPropKeys(metaChips);
		const out: TFile[] = [];
		for (const f of pool) {
			if (passesFilters(metaChips, buildDocMeta(this.app, f, now, propNames))) out.push(f);
		}
		return out;
	}

	// ─────────────────────────── 搜索 ───────────────────────────

	private schedule(): void {
		if (this.timer) window.clearTimeout(this.timer);
		this.timer = window.setTimeout(() => void this.run(), DEBOUNCE_MS);
	}

	private async run(): Promise<void> {
		const myId = ++this.runId;
		const expr = this.buildExpr();
		const allTerms = this.kwTexts();
		// 片段模式：整串输入即一个短语，不切词
		const phrase = this.query.replace(/[\r\n\t]+/g, " ").trim();
		const displayTerms = this.phraseOnly && phrase ? [phrase] : allTerms;
		const hasKw = !isEmptyLevel(expr);
		this.matches = [];
		this.visible = 0;
		this.selectedIndex = -1;
		// 重复组按结果下标索引；新检索会重排 matches → 旧的展开组下标失效，整批清空
		this.expandedDupGroups.clear();
		this.collapsedFiles.clear();
		this.foldAllMode = false;
		this.expandedInFoldAll.clear();
		this.hitCounts.clear();
		this.scoreCache.clear();
		this.rankCorpus = createRankCorpus();
		this.docTf.clear();
		this.docLen.clear();
		this.topScore = 0;
		this.relRankReady = false;
		this.resultsEl.empty();
		// 每次检索都重算归因哈希：关键词/模式变了，上一轮的「相关/不相关」不该继续沿用
		this.invalidateQueryHash();
		// 既无关键词又无筛选 → 不搜（避免"整库列出"这种无意义结果）
		if (!hasKw && !this.chips.length) {
			this.statusEl.textContent = "输入关键词，或用「筛选」按条件浏览。";
			this.renderEmptyState();
			return;
		}
		// 先出骨架屏：大库检索要读上千篇，没有视觉反馈会像"卡住了"
		this.showSkeleton();

		const allFiles = applyBookshelfScope(
			this.app.vault.getMarkdownFiles(),
			undefined,
			this.plugin.settings.ignoreFolders,
		);
		// ★ 先筛选、后读盘：读盘是唯一瓶颈，筛选能成比例降低读盘耗时
		let pool = this.applyFilters(allFiles);
		// 2026-11-16 修：「仅看收藏」原先是在**聚合之后、截断之后**才过滤（见下方旧注释）。
		// 后果：收藏的笔记排在 MAX_DOCS / 扫描顺序之后时会被整批漏掉，还会误报"收藏的笔记里没有命中"。
		// 现在是纯路径过滤 → 前移到读盘之前，既省读盘又不会漏。
		if (this.favOnly) {
			const favPaths = new Set(this.plugin.settings.favoriteNotes.map((f) => f.path));
			pool = pool.filter((f) => favPaths.has(f.path));
		}
		const files = pool.slice(0, MAX_DOCS);
		const scopeNote =
			(this.chips.length || this.favOnly) && allFiles.length !== files.length
				? `${files.length}（筛选自 ${allFiles.length}）`
				: `${files.length}`;

		this.statusEl.textContent = `正在检索 ${scopeNote} 篇…`;
		let scanned = 0;
		let readMs = 0;
		let matchMs = 0;
		let renderedOnce = false;
		/** 无关键词时（只筛不搜）不做正文匹配，全部准入。 */
		const passes = (content: string) => (!hasKw ? true : this.exprMatches(content, expr));
		// 正向词列表在整轮检索里不变 → 提到循环外。
		// 血案（2026-09-29）：原实现在**每篇文件**的循环里都 flattenLeaves(this.rows) 一次，
		// 大库等于白白重复几千次树遍历，是滚动发涩的主要来源之一。
		const allT = flattenLeaves(this.rows).filter((r) => !r.not).map((r) => r.text);
		// BM25：小写去重后的正向词（正文搜索期统计词频/文档频率用）。
		const lowerAllT = Array.from(new Set(allT.map((t) => t.toLowerCase()).filter(Boolean)));
		const started = Date.now();

		for (let i = 0; i < files.length; i += READ_CONCURRENCY) {
			if (myId !== this.runId) return;
			const slice = files.slice(i, i + READ_CONCURRENCY);

			const tRead = Date.now();
			// 标题模式不需读正文（只查 metadataCache）→ 省掉整轮读盘
			const texts: (string | null)[] = this.titleOnly
				? slice.map(() => null)
				: await Promise.all(
					slice.map(async (f) => {
						const cached = sharedCache.get(f.path, f.stat.mtime);
						if (cached !== null) return cached;
						try {
							const text = await this.app.vault.cachedRead(f);
							sharedCache.set(f.path, f.stat.mtime, text);
							return text;
						} catch {
							return null;
						}
					}),
				);
			readMs += Date.now() - tRead;
			if (myId !== this.runId) return;

			const tMatch = Date.now();
			for (let k = 0; k < slice.length; k++) {
				scanned++;
				const fileK = slice[k];
				const base = fileK.basename.toLowerCase();
				if (this.titleOnly) {
					// 标题模式：只按 metadataCache.headings 匹配，一条标题一个结果
					const hits = this.collectHeadingHits(fileK, expr, hasKw);
					if (hits.length) this.hitCounts.set(fileK.path, hits.length);
					// 标题命中标记/代表词也用**正向词**：原来用含否定词的 allTerms，
					// 「否明朝」会把带「明朝」的文件名标成标题命中（2026-11-16 修）
					const titleHit = allT.some((t) => base.includes(t.toLowerCase()));
					for (const h of hits) {
						if (this.matches.length >= MAX_MATCHES) break;
						this.matches.push({
							file: fileK,
							offset: -1,
							length: 0,
							titleHit,
							term: allT[0] ?? "",
							heading: h,
						});
					}
					continue;
				}
				// 片段模式：整串短语精确检索 → **每一个出现位置**一条结果（而非每篇最多 3 段）
				if (this.phraseOnly) {
					const pc = texts[k];
					if (pc !== null && phrase) {
						const hits = this.findPhraseHits(pc, phrase);
						if (hits.length) this.hitCounts.set(fileK.path, hits.length);
						for (const at of hits) {
							if (this.matches.length >= MAX_MATCHES) break;
							this.matches.push({
								file: fileK,
								offset: at,
								length: phrase.length,
								titleHit: false,
								term: phrase,
								para: this.phraseWindow(pc, at, phrase.length),
							});
						}
					}
					continue;
				}
				const content = texts[k];
				// BM25 语料统计：对**每个读到的文档**都累计 df/N/avgdl 与 per-term 词频
				// （df 必须反映整个扫描语料，不能只统计命中文档，否则 idf 失真）。
				if (content !== null && lowerAllT.length) {
					const tf = observeDoc(this.rankCorpus, content.toLowerCase(), lowerAllT);
					this.docTf.set(fileK.path, tf);
					this.docLen.set(fileK.path, content.length);
				}
				// 普通搜索：只匹配正文（大纲命中不算正文命中 → 结果不展示标题）
				const matched = !hasKw ? true : content !== null && passes(content);
				if (!matched) continue;
				// 定位命中段落只用**正向词**：排除词（非）不该被当作命中来展示段落（allT 已在循环外算好）。
				const titleHit = allT.some((t) => base.includes(t.toLowerCase()));
				if (content !== null && allT.length) {
					// 命中段落一条结果（最多 3 段），支持「展开整段」与按文件聚合
					const paras = this.matchingParagraphs(content, allT, 3);
					if (paras.length) {
						for (const p of paras) {
							if (this.matches.length >= MAX_MATCHES) break;
							this.matches.push({
								file: fileK,
								offset: p.offset,
								length: p.term.length,
								titleHit,
								term: p.term,
								para: p.text,
							});
						}
						continue;
					}
				}
				// 兜底（只筛不搜 / 未定位到段落）：每篇一条
				if (this.matches.length >= MAX_MATCHES) continue;
				this.matches.push({
					file: fileK,
					offset: -1,
					length: 0,
					titleHit,
					term: allTerms[0] ?? "",
				});
			}
			matchMs += Date.now() - tMatch;

			// 首屏尽快出结果
			if (!renderedOnce && this.matches.length) {
				this.visible = PAGE_SIZE;
				this.renderResults(displayTerms);
				renderedOnce = true;
			}
			this.statusEl.textContent = `已扫描 ${scanned}/${files.length} 篇，命中 ${this.matches.length} 篇…`;
		}

		if (myId !== this.runId) return;

		// 仅看收藏：已在读盘前作为纯路径过滤（2026-11-16），此处不再二次过滤 ——
		// 旧实现放在这里会先被 MAX_MATCHES 截断再过滤，收藏条目被挤掉时结果直接变空。

		// 排序：反馈权重优先 → 标题命中 → 修改时间。
		// ⚠️ 2026-10-06：原先只有「标题命中 + mtime」两级（全库无任何打分逻辑），
		// 用户反馈"想优化搜索权重"时才补上反馈层。权重表在 core/search-feedback.ts，
		// 有单测钉死 —— 权重写错肉眼完全看不出来（顺序只是"看起来随机"）。
		// 反馈是**惰性生效**的：打完分不立刻重排（否则下面的内容会往上跳、正在看的
		// 那条可能跑掉），由「按评价重排」按钮触发。理由见 renderResults 旁的说明。
		// ⚠️ BM25 前必须清分数缓存：首屏是在扫描中途渲染的，那时语料（df/N/avgdl）不完整，
		// 缓存里的分数会失真；扫描结束后用完整语料重算一次。
		this.scoreCache.clear();
		this.sortMatchesByFeedback();
		this.visible = PAGE_SIZE;
		this.renderResults(displayTerms);
		const extra =
			this.matches.length >= MAX_MATCHES
				? `（已达 ${MAX_MATCHES} 条统计上限，请增加关键词）`
				: "";
		const favTag = this.favOnly ? " · 仅看收藏" : "";
		const unit = this.phraseOnly ? "处" : this.titleOnly ? "条标题" : "篇";
		// 涉及文件数：与「命中条数」区分开，便于判断是少数笔记密集命中还是广泛散布
		const filesHit = new Set(this.matches.map((m) => m.file.path)).size;
		this.statusEl.textContent =
			`命中 ${this.matches.length} ${unit} · 涉及 ${filesHit} 个文件${extra}${favTag} · 扫描 ${scopeNote} 篇` +
			` · ${((Date.now() - started) / 1000).toFixed(1)}s（读盘 ${readMs}ms / 匹配 ${matchMs}ms）`;
	}

	/**
	 * 卡头上那枚**只读状态徽标**的内容（2026-10-06）。
	 *
	 * 为什么需要它：动作都收进 ⋯ 之后，卡头上没有任何收藏/评价的痕迹 ——
	 * 用户翻结果时看不出「哪些我标记过」。所以用一枚徽标把状态显式化，
	 * 而且它**可点**（点了就取消该项），保证「状态可见」与「可撤销」不矛盾。
	 *
	 * 优先级 = 排序权重同级（置顶 > 收藏 > 相关 > 稍后处理 > 不相关），
	 * 只显示最强的那一个 —— 五个徽标并排会把卡片头撑爆。
	 */
	private feedbackMarks(path: string): { text: string; title: string; verdict: SearchFeedbackVerdict } | null {
		const list = this.feedbackList;
		const qh = this.currentQueryHash();
		// ⚠️ 收藏有两个数据源：旧的 settings.favoriteNotes（收藏夹面板在用，★ 按钮写的也是它）
		// 与新的 searchFeedback 里的 star。两者都算「已收藏」——
		//   只看 searchFeedback → 老用户收藏过的笔记在卡头上看不到 ★（像"收藏丢了"）。
		// 取消时也要两处都清，否则会出现"徽标消失了但收藏夹里还在"。
		const isStarred =
			this.isFav(path) || hasFeedback(list, path, undefined, "star");
		const cands: Array<{ v: SearchFeedbackVerdict; on: boolean }> = [
			{ v: "pin", on: hasFeedback(list, path, undefined, "pin") },
			{ v: "star", on: isStarred },
			{ v: "related", on: hasFeedback(list, path, qh, "related") },
			{ v: "later", on: hasFeedback(list, path, undefined, "later") },
			{ v: "unrelated", on: hasFeedback(list, path, qh, "unrelated") },
		];
		for (const { v, on } of cands) {
			if (!on) continue;
			// 取最强项（上面的数组已按权重降序）
			const label = VERDICT_LABEL[v];
			const tip =
				v === "related" || v === "unrelated"
					? `${label}（只对本次检索生效）`
					: `${label}（对所有搜索生效）`;
			const glyph =
				v === "pin" ? "pin" : v === "star" ? "★" : v === "later" ? "🕘" : v === "related" ? "✓" : "✕";
			return { text: glyph, title: `${tip}（点击取消）`, verdict: v };
		}
		return null;
	}

	/** 反馈变化后就地刷新卡头徽标（不重排、不打断阅读位置）。 */
	private syncFeedbackUi(card: HTMLElement, path: string): void {
		const old = card.querySelector(".vc-search-hit-mark");
		old?.remove();
		const fbMark = this.feedbackMarks(path);
		if (!fbMark) return;
		// 徽标位置：卡头最后一个元素（⋯ 之前）
		const head = card.querySelector(".vc-search-hit-head") ?? card;
		const more = head.querySelector(".vc-search-hit-more");
		const mark = document.createElement("button");
		mark.className = "vc-search-hit-mark";
		mark.textContent = fbMark.text;
		mark.title = fbMark.title;
		mark.setAttribute("aria-label", fbMark.title);
		mark.addEventListener("click", (e) => {
			e.stopPropagation();
			void this.toggleVerdict(path, fbMark.verdict);
			this.syncFeedbackUi(card, path);
		});
		if (more) head.insertBefore(mark, more);
		else head.appendChild(mark);
	}

	/** 菜单打开状态下就地刷新各项选中态（点一下不必重开菜单）。 */
	private refreshFeedbackItems(menu: HTMLElement | null, path: string): void {
		if (!menu) return;
		const items = menu.querySelectorAll<HTMLElement>(".vc-search-hit-menu-fb");
		items.forEach((el) => {
			const v = el.getAttribute("data-v") as SearchFeedbackVerdict | null;
			if (!v) return;
			const active = this.hasVerdict(path, v);
			el.classList.toggle("is-on", active);
			el.textContent = (active ? "✓ " : "") + VERDICT_LABEL[v];
		});
	}

	/** 缓存的检索归因哈希（见 currentQueryHash）。空串 = 未计算。 */
	private _queryHash = "";
	// ══════════════ 结果反馈（2026-10-06）══════════════
	// 五项评判：置顶 / 收藏 / 稍后处理（全局）+ 相关 / 不相关（限本次检索）。
	// 数据与权重算法全在 core/search-feedback.ts（纯函数 + 单测），这里只做接线。

	/** 全部反馈（缺字段时按空数组，兼容旧 data.json）。 */
	private get feedbackList(): SearchFeedback[] {
		const list = this.plugin.settings.searchFeedback;
		return Array.isArray(list) ? list : [];
	}

	/**
	 * 当前检索的归因哈希（queryHash）。
	 * 供「相关 / 不相关」定位作用域；置顶/收藏/稍后处理不传（= 全局）。
	 * 惰性计算并缓存：一次 run() 内多次渲染都命中同一个值。
	 * 归因对象与「收藏此搜索」保持同源（query / mode / 布尔词组），
	 * 但**刻意不含筛选 chip** —— 筛选是临时收窄范围，不是换检索意图。
	 */
	private currentQueryHash(): string {
		if (this._queryHash) return this._queryHash;
		this._queryHash = queryFingerprint({
			query: this.query,
			mode: this.mode,
			any: flattenLeaves(this.rows)
				.filter((t) => !t.not && t.connector === "or")
				.map((t) => t.text),
		});
		return this._queryHash;
	}

	/** 检索意图变化时必须把缓存的 queryHash 扔掉（否则改了关键词仍沿用旧的归因）。 */
	private invalidateQueryHash(): void {
		this._queryHash = "";
	}

	/** 某篇笔记某项反馈是否已设置（菜单项显示「取消收藏」还是「收藏」）。 */
	private hasVerdict(path: string, verdict: SearchFeedbackVerdict): boolean {
		return hasFeedback(
			this.feedbackList,
			path,
			isQueryScoped(verdict) ? this.currentQueryHash() : undefined,
			verdict,
		);
	}

	/**
	 * 切换一项反馈：已设置则取消（列表式），未设置则写入。
	 * 取消用 removeFeedback（精确删一条），不是 upsert 空值 —— 否则会留下垃圾记录。
	 */
	private async toggleVerdict(
		path: string,
		verdict: SearchFeedbackVerdict,
	): Promise<void> {
		const scoped = isQueryScoped(verdict) ? this.currentQueryHash() : undefined;
		// 收藏走双写：settings.favoriteNotes（收藏夹面板的老数据源）+ searchFeedback
		//（排序权重要用）。两边都写、取消也都要清，否则会出现
		//「收藏夹里有、卡头上没星」或「星还在、收藏夹空了」这类不一致。
		const isStar = verdict === "star";
		const starredNow = isStar ? !this.isFav(path) : false;
		if (isStar) {
			if (starredNow) this.toggleFavorite(path);
			else this.removeFavorite(path);
		}
		const list = this.feedbackList;
		const on = isStar
			? starredNow
			: hasFeedback(list, path, scoped, verdict);
		const next = on
			? upsertFeedback(list, { path, queryHash: scoped, verdict, at: new Date().toISOString() })
			: removeFeedback(list, path, scoped, verdict);
		this.plugin.settings.searchFeedback = next;
		await this.plugin.saveSettings();
		// 收藏夹面板 / 工具栏「仅看收藏」按钮的显隐依赖 favoriteNotes
		if (isStar) {
			this.updateBadges();
			this.renderOverflow();
		}
	}

	/**
	 * 文档相关度（按 path 缓存：同一文件在一次检索里会有多条命中，分数相同，算一次即可）。
	 * 标题命中是按**文件名**判定的（扫描期 `base.includes(t)`），所以按文件缓存是准确的。
	 */
	private scoreOf(m: any): number {
		const path = m?.file?.path;
		if (typeof path !== "string") return 0;
		let s = this.scoreCache.get(path);
		if (s === undefined) {
			// 正文搜索有 BM25 词频时用真相关度（词频饱和 + idf + 长度归一化）；
			// 标题/短语模式没有正文词频，退回旧口径（命中数 + 标题命中）。
			const tf = this.docTf.get(path);
			s =
				tf !== undefined
					? bm25Score(tf, this.rankCorpus, this.docLen.get(path) ?? 0, !!m.titleHit)
					: scoreDoc(this.hitCounts.get(path) ?? 0, !!m.titleHit);
			this.scoreCache.set(path, s);
		}
		return s;
	}

	/** 把某文件的 BM25 分归一成「匹配度 %」（相对本轮最高分），用于分组头展示。 */
	private matchPercent(path: string): number {
		const top = this.topScore;
		if (!(top > 0)) return 0;
		const s = this.scoreCache.get(path) ?? 0;
		return Math.max(1, Math.round((s / top) * 100));
	}

	/**
	 * 按反馈权重排序（原地）。
	 * 反馈权重为**第一优先级**：置顶 > 收藏 > 相关 > 稍后处理 > 基准 > 不相关；
	 * 权重相同时依次比：相关度 → 标题命中 → mtime → 命中位置。
	 *
	 * 注意：同一文件可能有多条命中（不同段落），权重与相关度都相同 → 内部仍按 mtime/offset
	 * 稳定排列，不会因为加了权重或相关度就把同一篇的段落打散。
	 */
	private sortMatchesByFeedback(): void {
		const now = Date.now();
		const list = this.feedbackList;
		const qh = this.currentQueryHash();
		// 每个文件只算一次权重（一条 file 可能对应多条 match）
		const wCache = new Map<string, number>();
		const weightOf = (path: string): number => {
			let w = wCache.get(path);
			if (w === undefined) {
				w = computeWeight(list, path, qh, now);
				wCache.set(path, w);
			}
			return w;
		};
		this.matches.sort((a, b) => {
			const dw = weightOf(b.file.path) - weightOf(a.file.path);
			if (dw !== 0) return dw;
			// 权重相同 → 先比相关度（BM25：词频/稀有度/长度归一 + 标题命中）：「相关性排序」真正生效的就是这一句
			const ds = this.scoreOf(b) - this.scoreOf(a);
			if (ds !== 0) return ds;
			return (
				Number(b.titleHit) - Number(a.titleHit) ||
				b.file.stat.mtime - a.file.stat.mtime ||
				a.offset - b.offset
			);
		});
		// 记录本轮最高分：给「匹配度 %」做归一基准（只统计有正文词频的文件）。
		let top = 0;
		for (const m of this.matches) {
			const p = m.file.path;
			if (this.docTf.has(p)) {
				const s = this.scoreCache.get(p) ?? 0;
				if (s > top) top = s;
			}
		}
		this.topScore = top;
		// 记下本次相关性/反馈排序的名次，供「切回相关性」时恢复（不重算反馈 → 不破坏惰性生效）。
		this.matches.forEach((m, i) => this.relRank.set(m, i));
		this.relRankReady = true;
	}

	/** 搜索中骨架屏：给「正在找」一个明确的视觉反馈（结果出来后被 renderResults 整块替换）。 */
	private showSkeleton(): void {
		const wrap = this.resultsEl.createDiv({ cls: "vc-search-skeleton" });
		for (let i = 0; i < 4; i++) {
			const row = wrap.createDiv({ cls: "vc-search-skelrow" });
			row.createDiv({ cls: "vc-search-skelline is-title" });
			row.createDiv({ cls: "vc-search-skelline" });
		}
	}

	/**
	 * 结果集内自动标重：计算「内容完全相同」的分组（存入 dupSiblings）。
	 * 仅当开关开启时计算；关掉 / 已忽略组都不出现。放在 renderResults 开头调用，
	 * 排序、开关变更、忽略操作后的下一次渲染都会自动重算（无需额外 hook 设置事件）。
	 */
	private computeResultDupGroups(): void {
		this.dupSiblings.clear();
		if (!this.plugin.settings.searchResultDupMark) return;
		const min = this.plugin.settings.docDupMinLength ?? 20;
		const ignored = new Set((this.plugin.settings.searchDupIgnored ?? []).map((x) => x.hash));
		const near = this.plugin.settings.searchResultDupNear
			? (this.plugin.settings.searchResultDupNearThreshold ?? 0.9)
			: undefined;
		const inputs = this.matches.map((m, i) => ({
			index: i,
			text: m.para ?? m.heading?.text ?? "",
		}));
		this.dupSiblings = groupDuplicateMatches(inputs, { minNormLength: min, ignored, nearThreshold: near });
	}

	/** 在组内首条卡片上挂「重 ×N · 展开」徽标（默认折叠其余 N-1 条）。 */
	private appendDupBadge(card: HTMLElement, idx: number): void {
		const sibs = this.dupSiblings.get(idx);
		if (!sibs || sibs.length < 2) return;
		const first = sibs.reduce((a, b) => Math.min(a, b), idx);
		// 从属项已被折叠逻辑跳过；这里只会走到首条
		if (idx !== first) return;
		const expanded = this.expandedDupGroups.has(first);
		card.addClass("is-dup-group");
		let bw = card.querySelector<HTMLElement>(".vc-search-hit-badges");
		if (!bw) bw = card.createDiv({ cls: "vc-search-hit-badges" });
		const b = bw.createSpan({
			cls: "vc-search-hit-badge is-dup",
			text: `重 ×${sibs.length} · ${expanded ? "收起" : "展开"}`,
		});
		b.title = expanded
			? `这组有 ${sibs.length} 条内容完全相同，当前已展开。点此收起，只留本条。`
			: `这组有 ${sibs.length} 条内容完全相同（含本条），其余 ${sibs.length - 1} 条已折叠。点此展开逐条比对；⋯ 菜单可「忽略这组」。`;
		b.setAttribute("role", "button");
		b.setAttribute("tabindex", "0");
		b.setAttribute("aria-expanded", String(expanded));
		const fire = (e: Event) => {
			e.stopPropagation();
			this.toggleDupGroup(idx);
		};
		b.addEventListener("click", fire);
		b.addEventListener("keydown", (e) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				fire(e);
			}
		});
	}

	/** 把一条命中段落存进「待查片段」（与编辑器右键、本文重复视图同源，统一走 plugin.addSavedPhrase）。 */
	private async addParaToPhrases(text: string, sourcePath: string): Promise<void> {
		const t = text.trim();
		if (!t) {
			new Notice("这段内容太短，无法加入待查片段");
			return;
		}
		const r = await this.plugin.addSavedPhrase(t, { sourcePath });
		if (!r.ok) {
			new Notice(`更好的仓库：${r.reason ?? "保存失败"}`);
			return;
		}
		new Notice(r.truncated ? "已加入待查片段（超长部分已截断）" : "已加入待查片段");
	}

	/**
	 * 重复组折叠：同组只渲染首条，其余挂在首条卡片下（点徽标展开/收起）。
	 * 返回某 idx 是否应跳过渲染。仅当标重开关开启时生效（无 dupSiblings 时全渲染）。
	 * 折叠条不进 renderedIndexes → 键盘不会落到看不见的卡上。
	 */
	private isDupCollapsed(idx: number): boolean {
		const sibs = this.dupSiblings.get(idx);
		if (!sibs || sibs.length < 2) return false;
		const first = sibs.reduce((a, b) => Math.min(a, b), idx);
		// 组已展开 → 全部显示；组折叠 → 只留首条作为展开入口，从属项全部隐藏
		if (this.expandedDupGroups.has(first)) return false;
		return idx !== first;
	}

	/** 点「重 ×N」徽标：展开/收起该组；展开时顺带选中第一条，省得用户再按一次 ↓。 */
	private toggleDupGroup(idx: number): void {
		const sibs = this.dupSiblings.get(idx);
		if (!sibs || sibs.length < 2) return;
		const first = sibs.reduce((a, b) => Math.min(a, b), idx);
		if (this.expandedDupGroups.has(first)) this.expandedDupGroups.delete(first);
		else this.expandedDupGroups.add(first);
		this.selectedIndex = first;
		this.renderResults(this.kwTexts());
	}

	/** 点旧逻辑保留：在同组重复结果间循环跳转并选中（供未来"逐条比对"入口使用）。 */
	/** ⋯ 菜单「忽略这组」：按内容指纹记住，整组不再标重。 */
	private ignoreDupGroup(m: SearchMatch): void {
		const text = m.para ?? m.heading?.text ?? "";
		if (!text) return;
		const hash = dupHashOf(text);
		const list =
			this.plugin.settings.searchDupIgnored ?? (this.plugin.settings.searchDupIgnored = []);
		if (!list.some((x) => x.hash === hash)) {
			list.push({ hash, preview: text.slice(0, 40) });
			void this.plugin.saveSettings();
		}
	}

	private renderResults(terms: string[]): void {
		this.applySort();
		this.resultsEl.empty();
		this.rbar.style.display = this.matches.length ? "" : "none";
		this.renderedIndexes = [];
		if (!this.matches.length) {
			this.resultsEl.appendChild(

				buildEmptyState({
					icon: "search",
					text: this.favOnly
						? "收藏的笔记里没有命中。"
						: this.chips.length
							? "没有找到匹配的内容。"
							: "没有找到匹配的内容。",
					// B1 四态：一句原因 + 一个下一步动作（原仅 icon+text，用户不知该干什么）
					sub: this.favOnly
						? "当前只看收藏 —— 关掉「仅看收藏」再搜一次，或换个关键词。"
						: this.chips.length
							? "筛选条件太多可能把结果全滤掉了 —— 清掉条件，或换个更短的关键词。"
							: "换个关键词，或放宽「包含 / 不包含」条件再试。",
					action:
						this.favOnly || this.chips.length
							? {
									label: "清空筛选条件",
									primary: false,
									onClick: () => {
										this.chips = [];
										this.favOnly = false;
										this.afterFilterChange();
									},
								}
							: {
									label: "清空并重新输入",
									primary: false,
									onClick: () => {
										this.clearAll();
									},
								},
				}),

			);
			return;
		}
		this.computeResultDupGroups();
		const shown = Math.min(this.visible, this.matches.length);
		// 每个文件的命中**条数**（每篇最多 3 段 → 这里是"列出的段数"，用于计数的兜底口径）
		const perFile = new Map<string, number>();
		for (let i = 0; i < shown; i++) {
			const p = this.matches[i].file.path;
			perFile.set(p, (perFile.get(p) ?? 0) + 1);
		}
		let lastPath = "";
		for (let idx = 0; idx < shown; idx++) {
			const m = this.matches[idx];
			const file = m.file;

			// 按文件聚合：文件变化时输出分组头（同一文件的多条命中已相邻）
			if (this.groupByFile && file.path !== lastPath) {
				lastPath = file.path;
				this.buildFileGroupHead(file, perFile.get(file.path) ?? 1);
			}
			// 折叠的文件：只留分组头。卡片不渲染 → renderedIndexes 里没有它，键盘选择不会落到看不见的项
			if (this.groupByFile && this.isFileCollapsed(file.path)) continue;
			// 重复的从属项：组未展开时不渲染（首条作为展开入口仍在）
			if (this.isDupCollapsed(idx)) continue;

			const card = this.resultsEl.createDiv({ cls: "vc-search-hit-card" });
			card.dataset.idx = String(idx);
			// data-path：重排后要把视口锚点滚回原处，靠它反查卡片（2026-10-06）。
			// 只有 idx 不够 —— 排序一变 idx 就全变了，路径才是稳定标识。
			card.dataset.path = file.path;
			this.renderedIndexes.push(idx);
			card.setAttribute("role", "option");
			card.id = `vc-sr-${idx}`;
			card.setAttribute("aria-selected", String(idx === this.selectedIndex));
			if (idx === this.selectedIndex) card.classList.add("is-selected");
			if (this.groupByFile) card.addClass("is-grouped");

			// 主标题行：最左是「展开整段」（与复制/收藏同排，省掉原先独占的一行）；
			// 标题模式显示命中标题 + 层级；普通模式（非聚合）显示文件名
			const head = card.createDiv({ cls: "vc-search-hit-head" });

			// 「展开整段」只对命中段落（m.para）有意义；收起态也复用同一个按钮
			const snipKey = `${file.path}#${m.offset}`;
			const canExpand = !m.heading && !!m.para;
			// 「不需要展开」的判定（2026-10-25 用户反馈：点了内容也不变，容易误判）：
			// 折叠态本来就以命中处为窗口取文，若窗口已装下整段（窗口文本 === 原文），
			// 展开只会显示一模一样的内容 —— 这种卡片就不渲染按钮。
			const winText = canExpand ? this.hitWindowText(m.para as string, terms) : "";
			const canExpandUseful = canExpand && winText !== m.para;
			const isExp = canExpandUseful && this.expanded.has(snipKey);
			if (canExpandUseful) {
				const toggle = head.createEl("button", {
					cls: "vc-search-hit-expand" + (isExp ? " is-expanded" : ""),
					text: isExp ? "收起" : "展开",
				});
				toggle.title = isExp ? "收起为最多 2 行" : "展开整段内容";
				toggle.setAttribute("aria-expanded", String(isExp));
				toggle.addEventListener("click", (e) => {
					e.stopPropagation();
					if (this.expanded.has(snipKey)) this.expanded.delete(snipKey);
					else this.expanded.add(snipKey);
					// 原地只更新这一张卡（2026-10-25 用户反馈：以前这里调 renderResults 整表重建 DOM，
					// 展开的卡片会被挤到别的位置导致"找不到"）。正文两种态的差异只有两处 ——
					// 文本（窗口 vs 全段）和 is-expanded class —— 都能就地换，滚动位置与选中态天然不动。
					const nowExp = this.expanded.has(snipKey);
					toggle.textContent = nowExp ? "收起" : "展开";
					toggle.title = nowExp ? "收起为最多 2 行" : "展开整段内容";
					toggle.setAttribute("aria-expanded", String(nowExp));
					toggle.classList.toggle("is-expanded", nowExp);
					const snipEl = card.querySelector<HTMLElement>(".vc-search-hit-snip");
					if (snipEl && m.para) {
						snipEl.classList.toggle("is-expanded", nowExp);
						snipEl.innerHTML = highlightHtml(nowExp ? m.para : winText, terms);
					}
				});
			}

			let named = false;
			if (m.heading) {
				card.addClass("is-titlehit");
				head.createSpan({ cls: "vc-search-hit-name", title: m.heading.text }).innerHTML =
					highlightHtml(m.heading.text, terms);
				head.createSpan({ cls: "vc-search-title-lv", text: `H${m.heading.level}` });
				named = true;
			} else if (!this.groupByFile) {
				head.createSpan({ cls: "vc-search-hit-name", text: file.basename, title: file.path });
				named = true;
			}
			// 无文件名/标题时补一个弹性占位：把「复制 / 收藏」推到右侧，同时让「展开」留在最左
			if (!named) head.createSpan({ cls: "vc-search-hit-headfill" });

			// 标题模式（非聚合）：副行展示文件路径（定位信息）
			if (m.heading && !this.groupByFile) {
				const sub = card.createDiv({ cls: "vc-search-hit-sub" });
				sub.createSpan({ cls: "vc-search-hit-path", text: file.path, title: file.path });
			}

			// 元数据徽标（聚合模式下徽标在分组头，避免重复）
			if (!this.groupByFile) {
				const badges = this.fileBadges(file);
				if (badges.length) {
					const bw = card.createDiv({ cls: "vc-search-hit-badges" });
					for (const b of badges) {
						bw.createSpan({ cls: `vc-search-hit-badge ${b.cls}`, text: b.text, title: b.title });
					}
				}
			}

			const doCopy = () => {
				void navigator.clipboard?.writeText(this.linkText(file));
				new Notice("已复制");
			};

			// 复制（桌面直接显示；移动端由 CSS 收进 ⋯ 菜单，见 #11）
			// ── 结果卡片的动作全部收进「⋯」（2026-10-06 用户拍板：两端统一，省空间）──
			// 旧版：桌面平铺「复制 / ★」，手机收进 ⋯（CSS 把 ⋯ 在桌面 display:none）。
			// 现在：只有 ⋯，桌面手机一致。★ 之所以能收进去，是因为「反馈」有五项
			//（置顶/收藏/稍后处理/相关/不相关），平铺会把卡片头撑爆。
			// ⚠️ 收藏状态仍要在卡头可见（否则用户不知道哪些已收藏）→ 用一枚**只读徽标**表示，
			//    真正的操作入口在 ⋯ 里（徽标也可点，等价于「取消收藏」）。
			const fbMark = this.feedbackMarks(file.path);
			if (fbMark) {
				const mark = head.createEl("button", {
					cls: "vc-search-hit-mark",
					text: fbMark.text,
				});
				mark.title = fbMark.title;
				mark.setAttribute("aria-label", fbMark.title);
				mark.addEventListener("click", (e) => {
					e.stopPropagation();
					void this.toggleVerdict(file.path, fbMark.verdict);
					this.syncFeedbackUi(card, file.path);
				});
			}

			const moreHit = head.createEl("button", { cls: "vc-search-hit-more", text: "⋯" });
			moreHit.title = "更多操作（复制 / 收藏 / 评价）";
			moreHit.setAttribute("aria-label", "更多操作");
			let hitMenu: HTMLElement | null = null;
			/** 关闭菜单：点完一项后收起，避免菜单悬在结果上挡视线。 */
			const closeHitMenu = () => {
				hitMenu?.remove();
				hitMenu = null;
				moreHit.classList.remove("is-open");
			};
			moreHit.addEventListener("click", (e) => {
				e.stopPropagation();
				if (hitMenu) { closeHitMenu(); return; }
				hitMenu = head.createDiv({ cls: "vc-search-hit-menu" });
				// 分组一：通用动作
				const mc = hitMenu.createEl("button", { cls: "vc-search-hit-menu-item", text: "复制" });
				mc.addEventListener("click", (e2) => {
					e2.stopPropagation(); doCopy(); closeHitMenu();
				});
				// 分组二：留存类（全局作用域 —— 与查什么关键词无关）
				hitMenu.createDiv({ cls: "vc-search-hit-menu-sep" });
				hitMenu.createDiv({ cls: "vc-search-hit-menu-label", text: "留存（对所有搜索生效）" });
				const fbItems: Array<[SearchFeedbackVerdict, string]> = [
					["pin", "置顶"],
					["star", "收藏"],
					["later", "稍后处理"],
				];
				for (const [verdict, label] of fbItems) {
					const active = this.hasVerdict(file.path, verdict);
					const it = hitMenu!.createEl("button", {
						cls: "vc-search-hit-menu-item vc-search-hit-menu-fb" + (active ? " is-on" : ""),
						attr: { "data-v": verdict },
						text: (active ? "✓ " : "") + label,
					});
					it.addEventListener("click", (e2) => {
						e2.stopPropagation();
						void this.toggleVerdict(file.path, verdict);
						this.syncFeedbackUi(card, file.path);
						// 菜单内就地刷新各项的选中态（不关菜单：便于连续操作）
						this.refreshFeedbackItems(hitMenu, file.path);
					});
				}
				// 分组三：相关性（**只对本次检索生效**，换个关键词就失效）
				hitMenu.createDiv({ cls: "vc-search-hit-menu-sep" });
				hitMenu.createDiv({
					cls: "vc-search-hit-menu-label",
					text: "本次检索（换个关键词就失效）",
				});
				for (const verdict of ["related", "unrelated"] as SearchFeedbackVerdict[]) {
					const active = this.hasVerdict(file.path, verdict);
					const it = hitMenu!.createEl("button", {
						cls: "vc-search-hit-menu-item vc-search-hit-menu-fb" + (active ? " is-on" : ""),
						attr: { "data-v": verdict },
						text: (active ? "✓ " : "") + VERDICT_LABEL[verdict],
					});
					it.addEventListener("click", (e2) => {
						e2.stopPropagation();
						void this.toggleVerdict(file.path, verdict);
						this.syncFeedbackUi(card, file.path);
						this.refreshFeedbackItems(hitMenu, file.path);
					});
				}
				// 分组四：定位（放在最后，属"跳转"而非"评价"）
				hitMenu.createDiv({ cls: "vc-search-hit-menu-sep" });
				const jump = hitMenu.createEl("button", {
					cls: "vc-search-hit-menu-item",
					text: "打开笔记",
				});
				jump.addEventListener("click", (e2) => {
					e2.stopPropagation();
					closeHitMenu();
					this.selectedIndex = idx;
					this.applySelection();
					void this.openMatch(m);
				});
				// 分组五：重复处理（仅当该条属于某重复组时才给「忽略」；追查对所有有正文的卡可用）
				if ((this.dupSiblings.get(idx)?.length ?? 0) >= 2) {
					hitMenu.createDiv({ cls: "vc-search-hit-menu-sep" });
					hitMenu.createDiv({ cls: "vc-search-hit-menu-label", text: "重复内容" });
					const ign = hitMenu.createEl("button", {
						cls: "vc-search-hit-menu-item",
						text: "忽略这组",
					});
					ign.title = "不再把这段相同内容标记为重复（按内容记住，可在「设置 → 已忽略的搜索结果重复」清空）";
					ign.addEventListener("click", (e2) => {
						e2.stopPropagation();
						this.ignoreDupGroup(m);
						closeHitMenu();
						this.renderResults(this.currentDisplayTerms());
					});
					const cfd = hitMenu.createEl("button", {
						cls: "vc-search-hit-menu-item",
						text: "跨文件删除…",
					});
					cfd.title = "预览并选择保留哪一份；自动删除本期暂缓，执行将在更稳的迭代落地";
					cfd.addEventListener("click", (e2) => {
						e2.stopPropagation();
						closeHitMenu();
						const sibs = this.dupSiblings.get(idx) ?? [];
						const items = sibs.map((si) => {
							const mm = this.matches[si];
							return {
								path: mm.file.path,
								snippet: (mm.para ?? mm.heading?.text ?? "").slice(0, 80),
							};
						});
						new CrossFileDupDeleteModal(this.plugin, items).open();
					});
				}
				const para = m.para;
				if (para) {
					const chase = hitMenu.createEl("button", {
						cls: "vc-search-hit-menu-item",
						text: "追查全库",
					});
					chase.title = "以「片段模式」检索这段，列出它在全库出现的所有位置（命中 ≥2 即重复）";
					chase.addEventListener("click", (e2) => {
						e2.stopPropagation();
						closeHitMenu();
						this.runPhrase(para);
					});
					const addPhrase = hitMenu.createEl("button", {
						cls: "vc-search-hit-menu-item",
						text: "加入待查片段",
					});
					addPhrase.title = "保存这段命中内容到「待查片段」，之后可一键追查它在全库出现的所有位置（找重复片段用）";
					addPhrase.addEventListener("click", (e2) => {
						e2.stopPropagation();
						void this.addParaToPhrases(para, file.path);
						closeHitMenu();
					});
				}
				moreHit.classList.add("is-open");
			});
			// 点菜单外部关闭
			card.addEventListener("click", () => closeHitMenu());

			// 正文：普通模式展示命中段落；标题模式不显示正文（「展开整段」按钮已在标题行）
			if (!m.heading) {
				const snipWrap = card.createDiv({ cls: "vc-search-hit-snips" });
				if (m.para) {
					// 收起态：以命中处为中心取窗口（否则整段被截成 2 行、命中在后半段就看不到）
					const body = isExp ? m.para : this.hitWindowText(m.para, terms);
					const snip = snipWrap.createDiv({ cls: "vc-search-hit-snip" + (isExp ? " is-expanded" : "") });
					snip.innerHTML = highlightHtml(body, terms);
				} else {
					for (const text of this.snippetsFor(file, terms)) {
						const snip = snipWrap.createDiv({ cls: "vc-search-hit-snip" });
						// 同上：snippetsFor 的上下文是「命中前 90 字」，窄屏 2 行内看不到命中，这里再收拢一次
						snip.innerHTML = highlightHtml(this.hitWindowText(text, terms), terms);
					}
				}
			}
			card.addEventListener("click", () => {
				this.selectedIndex = idx;
				this.applySelection();
				void this.openMatch(m);
			});
			this.appendDupBadge(card, idx);
		}

		const rest = this.matches.length - shown;
		if (rest > 0) {
			if (this.visible >= MAX_RENDERED) {
				// 到顶：不再无限追加 DOM，改为提示收窄条件
				const tip = this.resultsEl.createDiv({ cls: "vc-search-morelimit" });
				tip.textContent = `已显示 ${shown} 条（为避免卡顿的显示上限），还有 ${rest} 条 —— 请增加关键词或用「筛选」收窄范围。`;
			} else {
				const more = this.resultsEl.createEl("button", {
					cls: "vc-search-more",
					text: `显示更多（剩余 ${rest} 条）`,
				});
				more.addEventListener("click", () => {
					this.visible = Math.min(this.visible + PAGE_SIZE, MAX_RENDERED);
					this.renderResults(terms);
				});
			}
		}
		this.renderSunkFooter(terms);
		this.updateFoldAllBtn();
	}

	/**
	 * 沉底提示条（2026-10-06）。
	 *
	 * 「不相关」会被排到最末，于是它们最容易撞上 MAX_RENDERED(300) 的渲染上限
	 * 而**完全看不见** —— 用户刚判过"这条没用"，结果连确认它沉到哪都做不到，
	 * 更别说发现"我之前判错过"。所以这里给一个显式出口：
	 *   有沉底项且还没展开 → 「N 条判为不相关，已沉底 · 展开查看」
	 *   展开后 → 「已展开全部沉底项 · 收起」（回到干净列表）
	 *
	 * 只统计**当前列表里真的被判定沉底**的条数（按 path 去重：一篇多命中只算一次）。
	 */
	private renderSunkFooter(terms: string[]): void {
		if (this.showSunk) {
			// 展开态：把渲染上限提到匹配总数，让沉底项真的进DOM
			this.visible = this.matches.length;
		}
		const qh = this.currentQueryHash();
		const sunkSet = new Set(
			this.feedbackList
				.filter((f) => f.verdict === "unrelated" && f.queryHash === qh)
				.map((f) => f.path),
		);
		if (!sunkSet.size) return;
		// 只算仍在结果里（被筛选掉的笔记不算 —— 那是筛选的结果，不是沉底）
		const present = new Set(this.matches.map((m) => m.file.path));
		let sunk = 0;
		for (const p of sunkSet) if (present.has(p)) sunk++;
		if (!sunk) return;
		const bar = this.resultsEl.createDiv({ cls: "vc-search-sunk" });
		const txt = this.showSunk
			? `已展开全部沉底项（${sunk} 条判为不相关）`
			: `${sunk} 条判为不相关，已沉底到列表末尾`;
		bar.createSpan({ text: txt });
		const btn = bar.createEl("button", {
			cls: "vc-search-sunk-btn",
			text: this.showSunk ? "收起" : "展开查看",
		});
		btn.addEventListener("click", () => {
			this.showSunk = !this.showSunk;
			if (!this.showSunk) this.visible = Math.min(this.visible, PAGE_SIZE);
			this.renderResults(terms);
		});
	}

	/**
	 * 文件分组头（Obsidian 风格）：折叠箭头 + 名称 + 路径 + 元数据徽标 + **文件内命中次数**（右对齐）。
	 * 整行可点 → 折叠 / 展开该文件的所有命中；折叠状态存 `collapsedFiles`（重新搜索时清空）。
	 * 计数口径：优先「关键词在全文出现的总次数」（Obsidian 语义），只筛不搜时退化为「列出条数」。
	 */
	private buildFileGroupHead(file: TFile, segments: number): void {
		const collapsed = this.isFileCollapsed(file.path);
		const gh = this.resultsEl.createDiv({ cls: "vc-search-filegroup" + (collapsed ? " is-collapsed" : "") });
		gh.setAttribute("role", "button");
		gh.setAttribute("aria-expanded", String(!collapsed));
		gh.createSpan({ cls: "vc-search-filegroup-toggle", text: collapsed ? "▶" : "▼" });
		// VC-08：非颜色线索，快速滑动时比细色条更容易被捕捉到「换文档了」
		const icon = gh.createSpan({ cls: "vc-search-filegroup-icon", text: "▤" });
		icon.setAttribute("aria-hidden", "true");
		gh.createSpan({ cls: "vc-search-filegroup-name", text: file.basename, title: file.path });
		gh.createSpan({ cls: "vc-search-filegroup-path", text: file.path });
		const gb = this.fileBadges(file);
		if (gb.length) {
			const bw = gh.createDiv({ cls: "vc-search-hit-badges" });
			for (const b of gb) bw.createSpan({ cls: `vc-search-hit-badge ${b.cls}`, text: b.text, title: b.title });
		}
		// 匹配度（BM25）：正文搜索时把相对最高分的百分比显出来，让"为什么这篇排最前"可见。
		// 放在命中计数之前（计数带 margin-left:auto 会把它顶到最右）。
		if (this.docTf.has(file.path) && this.topScore > 0) {
			const pct = this.matchPercent(file.path);
			const rel = gh.createSpan({ cls: "vc-search-filegroup-rel", text: `匹配 ${pct}%` });
			rel.title = "BM25 相关度（相对本轮最高分）：词频 + 词稀有度 + 长度归一化，越高的越可能是你要找的";
			rel.setAttribute("aria-label", `相关度 ${pct}%`);
		}
		// 命中次数（Obsidian 风格：每个文件都显示）：优先「全文出现总次数」，只筛不搜时退化为列出条数
		const hits = this.hitCounts.get(file.path);
		const count = hits != null && hits > 0 ? hits : segments;
		const cnt = gh.createSpan({ cls: "vc-search-filegroup-count", text: String(count) });
		cnt.title = hits != null && hits > 0 ? `本文件命中 ${hits} 处（列出 ${segments} 段）` : `本文件命中 ${segments} 条`;
		cnt.setAttribute("aria-label", cnt.title);
		gh.setAttribute("aria-label", `${file.basename}，命中 ${count} 处，${collapsed ? "已折叠" : "已展开"}`);
		gh.addEventListener("click", () => {
			this.toggleFileCollapsed(file.path);
			// 选中的项若正好被折叠起来 → 清掉选中，避免"回车打开看不见的项"
			if (this.matches[this.selectedIndex]?.file.path === file.path) this.selectedIndex = -1;
			this.renderResults(this.kwTexts());
		});
	}

	/** 某文件当前是否折叠：折叠全部模式「默认折叠、例外展开」，否则看显式集合。 */
	private isFileCollapsed(path: string): boolean {
		return this.foldAllMode ? !this.expandedInFoldAll.has(path) : this.collapsedFiles.has(path);
	}

	/** 点分组头：折叠 ↔ 展开某文件（兼容「折叠全部」模式下对单个文件的例外展开）。 */
	private toggleFileCollapsed(path: string): void {
		if (this.foldAllMode) {
			if (this.expandedInFoldAll.has(path)) this.expandedInFoldAll.delete(path);
			else this.expandedInFoldAll.add(path);
			return;
		}
		if (this.collapsedFiles.has(path)) this.collapsedFiles.delete(path);
		else this.collapsedFiles.add(path);
	}


	/** 显式设定文件分组折叠态（固定语义图标钮用；不再靠一颗钮 toggle 猜方向）。 */
	private setAllFileGroupsCollapsed(collapsed: boolean): void {
		this.foldAllMode = collapsed;
		this.expandedInFoldAll.clear();
		this.collapsedFiles.clear();
		this.selectedIndex = -1;
		this.renderResults(this.kwTexts());
	}

	/** 状态回显：按折叠与否置灰对应的一颗（不换语义、不静默无反应）。 */
	private updateFoldAllBtn(): void {
		if (!this.foldAllExpandBtn || !this.foldAllCollapseBtn) return;
		const anyCollapsed = this.foldAllMode || this.collapsedFiles.size > 0;
		this.foldAllExpandBtn.disabled = !anyCollapsed;
		this.foldAllCollapseBtn.disabled = anyCollapsed;
	}

	/**
	 * 按当前排序口径**就地**重排 matches（renderResults 开头调用，键盘导航 / 分组相邻性都建立在
	 * 「渲染顺序 == matches 顺序」上，所以排序必须落在数组本身而不是渲染副本）。
	 *
	 * rel = **相关度优先的默认序**：这里不重排，直接沿用 run() 里 sortMatchesByFeedback 排好的
	 * 顺序（反馈权重 → 相关度 → 标题命中 → mtime → 命中位置）。
	 * ⚠️ 以前这里对 "rel" 直接 return，而当时的基准链里没有相关度 → 实际是纯扫描序，
	 * 菜单上的「相关性」名不副实。2026-10-31 修正：相关度已插进基准链，这里保持沿用即可。
	 * mtime/ctime = 笔记时间新→旧，平局保持原相对顺序（稳定排序）。
	 */
	private applySort(): void {
		if (this.matches.length < 2) return;
		// selectedIndex 存的是 matches 下标；排序重排数组后必须让选中态跟着**对象**走，
		// 否则切排序时 ↑↓ 选中的是 A，回车打开的却是同一位置的新 B。
		const selected = this.matches[this.selectedIndex] ?? null;
		if (this.sortBy === "rel") {
			// 相关性：恢复 `sortMatchesByFeedback` 排好的名次（BM25 相关度 + 反馈）。
			// 旧实现直接 return → 切到时间排序再切回「相关性」会残留在时间序（名不副实）。
			// 用快照而非重算：既恢复顺序，又不每次 render 重跑反馈排序（保住「反馈惰性生效」）。
			if (!this.relRankReady) return; // 尚未排序（如测试直接注入 matches）→ 保持原序
			this.matches.sort((a, b) => (this.relRank.get(a) ?? 0) - (this.relRank.get(b) ?? 0));
		} else {
			const key = (m: any) =>
				this.sortBy === "mtime" ? m.file?.stat?.mtime ?? 0 : m.file?.stat?.ctime ?? 0;
			this.matches = this.matches
				.map((m, i) => ({ m, i }))
				.sort((a, b) => key(b.m) - key(a.m) || a.i - b.i)
				.map((x) => x.m);
		}
		if (selected) this.selectedIndex = this.matches.indexOf(selected);
	}

	/** 当前查询归一化后的关键词（换行/制表视作分隔）。 */
	private currentTerms(): string[] {
		// 片段模式：整串输入就是一个"词"，不切分（否则「找重复片段」会被切成关键词）
		if (this.phraseOnly) {
			const p = this.query.replace(/[\r\n\t]+/g, " ").trim();
			return p ? [p] : [];
		}
		return splitTerms(this.query.replace(/[\r\n\t]+/g, " "));
	}

	/**
	 * 找出正文中含关键词的段落（最多 limit 段，用于结果展示与「展开整段」）。
	 *
	 * 挑选策略（对齐 Obsidian 的"让每个命中都露面"）：
	 *   1) 贪心挑"能新覆盖最多关键词"的段——优先含词最多的段，并保证每个关键词至少露面一次；
	 *   2) 关键词都露面后仍有余量 → 按文档顺序补足；
	 *   3) 最终按 offset 排序展示，保持正文阅读顺序。
	 * 旧做法是"按文档顺序取前 N 个含任一词的段"，会导致靠前的段若都只含同一个词，
	 * 其余关键词永远看不到 → 用户误以为「且」没生效（其实整篇匹配是对的）。
	 */
	private matchingParagraphs(
		content: string,
		terms: string[],
		limit: number,
	): { text: string; offset: number; term: string }[] {
		const out: { text: string; offset: number; term: string }[] = [];
		if (!terms.length) return out;
		const spans: Array<[number, number]> = [];
		let start = 0;
		const re = /\n\s*\n/g;
		let m: RegExpExecArray | null;
		while ((m = re.exec(content)) !== null) {
			spans.push([start, m.index]);
			start = m.index + m[0].length;
		}
		spans.push([start, content.length]);
		// 候选段：记录每段命中了哪些词
		const cand: { text: string; offset: number; hits: string[] }[] = [];
		for (const [s, e] of spans) {
			const raw = content.slice(s, e);
			if (!raw.trim()) continue;
			const hits = terms.filter((t) => {
				const fold = /[A-Za-z]/.test(t);
				return (fold ? raw.toLowerCase() : raw).includes(fold ? t.toLowerCase() : t);
			});
			if (hits.length) cand.push({ text: raw, offset: s, hits });
		}
		const picked = new Set<number>();
		const covered = new Set<string>();
		// 1) 贪心覆盖：每轮挑"新增覆盖关键词最多"的段
		while (out.length < limit) {
			let best = -1;
			let bestGain = 0;
			for (let i = 0; i < cand.length; i++) {
				if (picked.has(i)) continue;
				const gain = cand[i].hits.filter((t) => !covered.has(t)).length;
				if (gain > bestGain) {
					bestGain = gain;
					best = i;
				}
			}
			if (best < 0) break;
			picked.add(best);
			for (const t of cand[best].hits) covered.add(t);
			out.push({ text: cand[best].text, offset: cand[best].offset, term: cand[best].hits[0] });
		}
		// 2) 余量按文档顺序补足，保持"最多 limit 段"的观感
		for (let i = 0; i < cand.length && out.length < limit; i++) {
			if (picked.has(i)) continue;
			picked.add(i);
			out.push({ text: cand[i].text, offset: cand[i].offset, term: cand[i].hits[0] });
		}
		// 3) 展示顺序回归正文顺序
		out.sort((a, b) => a.offset - b.offset);
		return out;
	}

	/**
	 * 标题/大纲命中收集：读 metadataCache.headings，行号永远最新，跳标题行天然免疫漂移。
	 *
	 * 2026-11-16 修：这里原先只看「任一词出现」（`terms.some`），于是
	 *  · 否定词被当正向词 —— 「内阁制 否明朝」在标题模式下会列出只含「明朝」的标题；
	 *  · AND 退化成 OR —— 「甲 乙」两条词任一条出现就算命中，与正文搜索口径不一致。
	 * 现在直接把**表达式在标题文本上求值**，组/或/否 与正文搜索同一套规则。
	 * 边界（如实告知）：标题模式不读正文，所以「整篇不含 xx」只能落到标题级 —— 标题里没这个词即算通过。
	 */
	private collectHeadingHits(
		file: TFile,
		expr: ExprLevel,
		hasKw: boolean,
	): { level: number; text: string; line: number }[] {
		if (!hasKw) return [];
		const cache = this.app.metadataCache.getFileCache(file);
		const headings = cache?.headings ?? [];
		if (!headings.length) return [];
		const out: { level: number; text: string; line: number }[] = [];
		for (const h of headings) {
			if (!h.heading) continue;
			if (!evaluateExprAgainstText(expr, h.heading)) continue;
			out.push({ level: h.level, text: h.heading, line: h.position.start.line });
		}
		return out;
	}

	/** 展开 / 收起全部命中段落（2026-12-02：拆成两个明确动作，图标钮各管一件）。 */
	private setExpandAll(expand: boolean): void {
		if (!expand) {
			this.expanded.clear();
		} else {
			for (const m of this.matches) {
				if (m.para) this.expanded.add(`${m.file.path}#${m.offset}`);
			}
		}
		this.renderResults(this.kwTexts());
	}

	/**
	 * 收起态摘要：以**首个命中**为中心取一段窗口（命中前只留少量上下文，命中后多留一些）。
	 *
	 * 旧实现直接展示整段、由 CSS 截成 2 行 → 命中若落在段落后半段就被截掉，
	 * 用户必须点「展开」才看得到命中（2026-09-28 反馈「命中位置不对 / 要展开才看到」）。
	 * 前置上下文刻意压到约 18 字：窄屏一行约 26 字，保证命中出现在**前两行内**（即收起态可见）。
	 */
	private hitWindowText(text: string, terms: string[], lead = 18, trail = 130): string {
		if (!terms.length || !text) return text;
		const fold = terms.some((t) => /[A-Za-z]/.test(t));
		const hay = fold ? text.toLowerCase() : text;
		let at = -1;
		let len = 0;
		for (const raw of terms) {
			const needle = fold ? raw.toLowerCase() : raw;
			if (!needle) continue;
			const i = hay.indexOf(needle);
			if (i >= 0 && (at < 0 || i < at)) {
				at = i;
				len = needle.length;
			}
		}
		if (at < 0) return text; // 没找到命中（理论上不会）：原样返回
		const start = Math.max(0, at - lead);
		const end = Math.min(text.length, at + len + trail);
		return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
	}

	/**
	 * 片段模式：找出正文中某短语的**所有**出现位置（非重叠）。
	 * 大小写不敏感仅在短语含 ASCII 字母时启用（与既有检索口径一致，避免中文被误折叠）。
	 */
	private findPhraseHits(content: string, phrase: string): number[] {
		const out: number[] = [];
		if (!content || !phrase) return out;
		const fold = /[A-Za-z]/.test(phrase);
		const hay = fold ? content.toLowerCase() : content;
		const needle = fold ? phrase.toLowerCase() : phrase;
		let i = hay.indexOf(needle);
		while (i >= 0) {
			out.push(i);
			i = hay.indexOf(needle, i + needle.length);
		}
		return out;
	}

	/** 片段模式：以命中处为中心取一段窗口（命中前 60 字、命中后 160 字），供结果卡展示。 */
	private phraseWindow(content: string, at: number, len: number): string {
		const start = Math.max(0, at - 60);
		const end = Math.min(content.length, at + len + 160);
		return content.slice(start, end);
	}

	/**
	 * 待查片段面板：保存 / 一键重跑 / 改名 / 删除 / 批量统计命中。
	 * 用途：日常读笔记发现重复片段 → 存一份 → 之后随时用搜索的高速检索找出它出现的所有位置。
	 * 入口（2026-09-29 新增）：编辑器里选中一段文本 → 右键菜单或命令，直接存进这里。
	 */
	private renderPhrasePanel(): void {
		const p = this.phrasePanelEl;
		p.empty();
		p.createDiv({
			cls: "vc-search-panel-label",
			text: "待查片段：保存后随时重跑，找出它在库里出现的所有位置",
		});

		const saveRow = p.createDiv({ cls: "vc-search-phraserow" });
		const saveBtn = saveRow.createEl("button", { cls: "vc-search-ghostbtn", text: "保存当前片段" });
		saveBtn.title = "把输入框里的整段文本保存为待查片段";
		saveBtn.addEventListener("click", () => {
			const text = (this.inputEl.value ?? "").replace(/[\r\n\t]+/g, " ").trim();
			if (!text) {
				new Notice("输入框是空的：先粘贴或输入一段文本");
				return;
			}
			void this.plugin.addSavedPhrase(text).then((r) => {
				if (!r.ok) {
					new Notice(r.reason ?? "保存失败");
					return;
				}
				new Notice(r.truncated ? "已保存（超长部分已截断）" : "已保存到待查片段");
				this.renderPhrasePanel();
			});
		});
		const batchBtn = saveRow.createEl("button", { cls: "vc-search-ghostbtn", text: "批量统计命中" });
		batchBtn.title = "逐条统计每个片段在库里出现的次数（命中 ≥2 的就是重复片段）";
		batchBtn.addEventListener("click", () => void this.batchCountPhrases(batchBtn));

		const list = this.plugin.settings.savedPhrases ?? [];
		if (!list.length) {
			p.createDiv({
				cls: "vc-search-phraseempty",
				text: "还没有保存的片段。可在编辑器里选中一段文本 → 右键「加入待查片段」。",
			});
			return;
		}
		const ul = p.createDiv({ cls: "vc-search-phraselist" });
		for (const it of list) {
			const row = ul.createDiv({ cls: "vc-search-phraseitem" });
			const hits = this.phraseHits.get(it.id);
			if (hits !== undefined) {
				const badge = row.createSpan({
					cls: `vc-search-phrasehits${hits >= 2 ? " is-dup" : ""}`,
					text: hits >= 2 ? `重复 ${hits}` : `${hits}`,
				});
				badge.title = hits >= 2 ? `在库里出现 ${hits} 次 —— 重复片段` : `在库里出现 ${hits} 次`;
			}
			const main = row.createDiv({ cls: "vc-search-phrasemain" });
			main.createDiv({
				cls: "vc-search-phrasetext",
				text: it.note || it.text,
				title: it.text,
			});
			if (it.sourcePath) {
				const src = main.createDiv({ cls: "vc-search-phrasesrc", text: it.sourcePath });
				src.title = `来源：${it.sourcePath}（点击打开）`;
				src.addEventListener("click", () => {
					void this.app.workspace.openLinkText(it.sourcePath!, "/", false);
				});
			}
			const runBtn = row.createEl("button", { cls: "vc-search-ghostbtn", text: "检索" });
			runBtn.title = "以片段模式重跑这条";
			runBtn.addEventListener("click", () => this.runPhrase(it.text));

			const renBtn = row.createEl("button", { cls: "vc-search-ghostbtn", text: "改名" });
			renBtn.title = "给这条片段起个好认的备注名（原文不变）";
			renBtn.addEventListener("click", () => {
				const input = main.createEl("input", { type: "text", value: it.note ?? "" });
				input.className = "vc-search-phrasenote";
				input.placeholder = "备注名…（留空显示原文）";
				input.focus();
				let done = false;
				const commit = () => {
					if (done) return;
					done = true;
					void this.plugin.renameSavedPhrase(it.id, input.value).then(() => this.renderPhrasePanel());
				};
				input.addEventListener("keydown", (ev) => {
					if (ev.key === "Enter") commit();
					else if (ev.key === "Escape") {
						done = true;
						this.renderPhrasePanel();
					}
				});
				input.addEventListener("blur", commit);
			});

			const del = row.createEl("button", { cls: "vc-search-ghostbtn", text: "删除" });
			del.title = "从清单里移除";
			del.addEventListener("click", () => {
				void this.plugin.removeSavedPhrase(it.id).then(() => {
					this.phraseHits.delete(it.id);
					this.renderPhrasePanel();
				});
			});
		}
	}

	/** 批量统计每条待查片段的库内命中次数（≥2 即重复片段）。 */
	private async batchCountPhrases(btn: HTMLButtonElement): Promise<void> {
		const list = this.plugin.settings.savedPhrases ?? [];
		if (!list.length) {
			new Notice("清单是空的");
			return;
		}
		btn.disabled = true;
		const orig = btn.textContent ?? "批量统计命中";
		try {
			for (let i = 0; i < list.length; i++) {
				btn.textContent = `统计中 ${i + 1}/${list.length}…`;
				const it = list[i];
				this.phraseHits.set(it.id, await this.countPhraseHits(it.text));
				this.renderPhrasePanel();
			}
			const dups = list.filter((x) => (this.phraseHits.get(x.id) ?? 0) >= 2);
			new Notice(
				dups.length
					? `统计完成：${dups.length} 条是重复片段（命中 ≥2）`
					: "统计完成：没有发现重复片段",
			);
		} catch (e) {
			new Notice("统计失败：" + (e instanceof Error ? e.message : String(e)));
		} finally {
			btn.disabled = false;
			btn.textContent = orig;
		}
	}

	/** 统计某片段在库里出现的总次数（走 sharedCache 复用读盘结果，不重复读盘）。 */
	private async countPhraseHits(phrase: string): Promise<number> {
		const p = phrase.trim();
		if (!p) return 0;
		const files = applyBookshelfScope(
			this.app.vault.getMarkdownFiles(),
			undefined,
			this.plugin.settings.ignoreFolders,
		);
		let total = 0;
		for (let i = 0; i < files.length; i += READ_CONCURRENCY) {
			const slice = files.slice(i, i + READ_CONCURRENCY);
			const texts = await Promise.all(
				slice.map(async (f) => {
					const cached = sharedCache.get(f.path, f.stat.mtime);
					if (cached !== null) return cached;
					try {
						const t = await this.app.vault.cachedRead(f);
						sharedCache.set(f.path, f.stat.mtime, t);
						return t;
					} catch {
						return null;
					}
				}),
			);
			for (const t of texts) {
				if (!t) continue;
				let at = t.indexOf(p);
				while (at >= 0) {
					total++;
					at = t.indexOf(p, at + p.length);
				}
			}
		}
		return total;
	}

	/** 外部（命令 / 编辑器右键菜单）新增片段后同步刷新清单。 */
	refreshPhrasePanel(): void {
		if (this.phrasePanelEl) this.renderPhrasePanel();
	}

	/** 以片段模式检索指定文本（供外部调用，如保存后立刻检索）。 */
	runPhrase(text: string): void {
		const t = (text ?? "").replace(/[\r\n\t]+/g, " ").trim();
		if (!t) return;
		this.inputEl.value = t;
		this.query = t;
		this.phraseOnly = true;
		this.titleOnly = false;
		this.updateBadges();
		this.updateExplain();
		void this.run();
	}

	/** 每篇最多 2 段命中上下文（每段命中处前后各 ~90 字）。 */
	private snippetsFor(file: TFile, terms: string[]): string[] {
		const content = sharedCache.get(file.path, file.stat.mtime);
		if (!terms.length) return [file.parent?.path ? `${file.parent.path}/` : file.path];
		if (!content) return [file.basename];
		const snips = findSnippets(content, terms, 2, 90);
		return snips.length ? snips.map((s) => s.text) : [file.basename];
	}

	// ─────────────────────────── 打开 ───────────────────────────

	/**
	 * 打开笔记并**跳到命中位置**（像 Obsidian 原生搜索那样落在真实位置）；已打开的笔记复用原标签。
	 *
	 * ★ 血案（2026-09-22 用户实测「跳过去停在文档顶部、正文还没渲染」）两处根因：
	 *   ① **阅读模式没有 editor**：`MarkdownView.editor` 在 preview 模式下访问会抛异常，
	 *      原来直接 `view.editor.setSelection(...)` → 定位整段失效（只能看到打开的顶部）；
	 *      阅读模式必须走 `leaf.setEphemeralState({line, ch, scroll:true})`（与点 `[[笔记#标题]]` 同一机制）。
	 *   ② **打开瞬间视图/布局未就绪**：新标签页 view 仍在加载（甚至 deferred），
	 *      此时调 scrollIntoView 会落空 → 停在顶部。改为「先定位再打开」（eState 交给内核）
	 *      + 就绪后补两次滚动（幂等），并用 `loadIfDeferred()` 唤醒后台延迟视图。
	 */
	private async openMatch(m: SearchMatch): Promise<void> {
		const file = m.file;
		this.recordHistory(this.query);
		try {
			// 先算目标位置（§4.15）：**两种模式都不再信任搜索时的行号** ——
			// 标题行号虽来自 metadataCache，但标题改名/删除后旧行号会指向别的内容。
			let pos: EditorPosition | null = null;
			if (m.heading) {
				const content = await this.latestContent(file);
				const line = content
					? findHeadingLine(content, m.heading.text, m.heading.line)
					: m.heading.line;
				if (line !== null && line !== undefined) pos = { line, ch: 0 };
				else {
					// 标题没了：退而按关键词落点，别让"跳过去停在顶部"变成默认结局
					pos = await this.relocate(file, m);
					new Notice("该标题可能已改名或删除，已按关键词就近定位");
				}
			} else {
				pos = await this.relocate(file, m);
				if (!pos) new Notice("已打开笔记，但原文可能已变动，未能定位到匹配位置");
			}
			const existing = this.findLeafFor(file.path);
			let leaf: WorkspaceLeaf;
			if (existing) {
				this.app.workspace.setActiveLeaf(existing, { focus: true });
				leaf = existing;
				await this.loadLeafIfDeferred(leaf);
			} else {
				leaf = this.app.workspace.getLeaf("tab");
				// openState.eState 由内核在视图渲染完成后应用 → 打开即到位，不会先闪到顶部
				await leaf.openFile(
					file,
					pos ? { eState: { line: pos.line, ch: pos.ch, scroll: true }, active: true } : { active: true },
				);
				await this.loadLeafIfDeferred(leaf);
			}
			if (pos) await this.revealInLeaf(leaf, pos, m.heading ? undefined : m.term);
			// 回程入口：打开成功后给一颗「回到搜索」胶囊，省掉"去一排标签里找搜索页"
			showSearchReturn(this.plugin, {
				searchLeaf: this.leaf,
				viewType: this.getViewType(),
				path: file.path,
				query: this.query,
				hits: this.matches.length,
			});
		} catch (e) {
			new Notice(`打开失败：${e instanceof Error ? e.message : String(e)}`);
		}
	}

	/** 后台标签页会被内核延迟加载（DeferredView）；唤醒后再定位，否则 view 不是 MarkdownView。 */
	private async loadLeafIfDeferred(leaf: WorkspaceLeaf): Promise<void> {
		try {
			const l = leaf as unknown as { loadIfDeferred?: () => Promise<void> };
			await l.loadIfDeferred?.();
		} catch (e) {
		  /* 老版本无此 API / 已就绪，忽略 */
		  swallow('views/ai-search-view:silent', e)
		}
	}

	/**
	 * 在叶子内滚动到目标行。两种视图模式走**两条不同的路**（别再混用）：
	 *   · 编辑模式（source / 实时预览）→ 有 editor：选中命中词 + scrollIntoView；
	 *   · 阅读模式（preview）→ 无 editor：只能 `leaf.setEphemeralState`（编辑模式也兼容）。
	 * 打开瞬间布局未稳定时滚动会落空（症状：停在顶部）→ 等视图就绪，再在 120/400ms 各补一次（幂等）。
	 */
	private async revealInLeaf(leaf: WorkspaceLeaf, pos: EditorPosition, term?: string): Promise<void> {
		for (let i = 0; i < 12; i++) {
			if (leaf.view instanceof MarkdownView) break;
			await new Promise((r) => window.setTimeout(r, 40));
		}
		const apply = () => {
			const view = leaf.view;
			if (!(view instanceof MarkdownView)) return;
			if (this.hasEditor(view)) {
				// 命中词一并选中（对齐 Obsidian 原生搜索结果的高亮反馈）
				const to: EditorPosition = { line: pos.line, ch: pos.ch + Math.max(1, (term ?? "").length) };
				try {
					view.editor.setSelection(pos, to);
				} catch {
					view.editor.setCursor(pos);
				}
				view.editor.scrollIntoView({ from: pos, to: pos }, true);
				return;
			}
			this.applyEphemeralLine(leaf, pos);
		};
		apply();
		this.revealTimers.push(window.setTimeout(apply, 120));
		this.revealTimers.push(window.setTimeout(apply, 400));
	}

	/** 阅读模式定位：ephemeral state 是内核公开入口，渲染完成后仍会应用。 */
	private applyEphemeralLine(leaf: WorkspaceLeaf, pos: EditorPosition): void {
		try {
			leaf.setEphemeralState({ line: pos.line, ch: pos.ch, scroll: true });
		} catch (e) {
		  /* 版本不支持时忽略 */
		  swallow('views/ai-search-view:silent', e)
		}
		try {
			// 阅读模式兜底：内核未公开 API，缺失则跳过（存在时等价"跳转到该行"）
			const pm = (leaf.view as unknown as { previewMode?: { applyScroll?: (l: number, c?: boolean) => void } })
				?.previewMode;
			pm?.applyScroll?.(pos.line, true);
		} catch (e) {
		  /* 未公开 API 版本差异，忽略 */
		  swallow('views/ai-search-view:silent', e)
		}
	}

	/**
	 * 该 Markdown 视图是否可写：阅读模式没有 editor，直接访问 editor getter 会抛异常。
	 * ★ 凡是要碰 `view.editor` 的地方都必须先过这里（血案：relocate 里裸取 editor → 阅读模式抛错，
	 *   连"打开"都被 catch 吞掉）。
	 */
	private hasEditor(view: MarkdownView): boolean {
		try {
			const mode = (view as unknown as { getMode?: () => string }).getMode?.();
			if (mode === "preview") return false;
			return !!view.editor;
		} catch {
			return false;
		}
	}

	/** 已打开编辑器里的**实况缓冲**文本（脏缓冲优先，行号最准）；阅读模式 / 未打开 → null（回落到缓存或读盘）。 */
	private openBufferText(path: string): string | null {
		const leaf = this.findLeafFor(path);
		const v = leaf?.view;
		if (!(v instanceof MarkdownView) || !this.hasEditor(v)) return null;
		try {
			return v.editor.getValue();
		} catch {
			return null;
		}
	}

	private findLeafFor(path: string): WorkspaceLeaf | null {
		const found: WorkspaceLeaf[] = [];
		this.app.workspace.iterateAllLeaves((l) => {
			const v = l.view;
			if (v instanceof MarkdownView && v.file?.path === path) found.push(l);
		});
		return found[0] ?? null;
	}

	/**
	 * ★ 点击时**重新定位**：编辑后（尤其脏缓冲）行号可能漂移，因此不再信任搜索时存下的偏移。
	 * 优先用已打开编辑器里的**实况缓冲**取最新内容，按代表词就近定位；找不到（原词被删）返回 null → 只打开不跳。
	 */
	private async relocate(file: TFile, m: SearchMatch): Promise<EditorPosition | null> {
		// 代表词可能被删，但同组的其它词还在 —— 一律带上兜底词，别因为一个词没了就放弃落点
		const terms = [m.term, ...this.currentDisplayTerms()].filter(Boolean);
		if (!terms.length) return null;
		const content = await this.latestContent(file);
		if (!content) return null;
		const res = relocateInContent(content, {
			terms,
			oldOffset: m.offset,
			context: m.para ?? this.snippetsFor(file, terms).join(" "),
		});
		if (!res) return null;
		if (res.strategy === "context") {
			// 原文变动过：落点是"就近"而非精确命中，必须说清，否则用户以为跳错地方
			new Notice("原文已变动，已按命中上下文就近定位");
		}
		return { line: res.line, ch: res.ch };
	}

	/**
	 * 点击这一刻的**最新文本**：实况缓冲（脏缓冲最准）→ 同 mtime 缓存 → 读盘并回填缓存。
	 * §4.15 的核心前提：定位不能信任搜索时的偏移，必须先拿最新文本。
	 */
	private async latestContent(file: TFile): Promise<string | null> {
		const buf = this.openBufferText(file.path);
		if (buf !== null) return buf;
		const cached = sharedCache.get(file.path, file.stat.mtime);
		if (cached !== null) return cached;
		try {
			const text = await this.app.vault.cachedRead(file);
			// 顺手回填：文件已保存新版，下一次点击（或摘要）不必再读盘
			if (typeof text === "string") sharedCache.set(file.path, file.stat.mtime, text);
			return text;
		} catch {
			return null;
		}
	}

	// ─────────────────────────── 收藏 ───────────────────────────

	private isFav(path: string): boolean {
		return this.plugin.settings.favoriteNotes.some((f) => f.path === path);
	}

	private toggleFavorite(path: string): void {
		const notes = this.plugin.settings.favoriteNotes;
		const idx = notes.findIndex((f) => f.path === path);
		if (idx >= 0) notes.splice(idx, 1);
		else notes.push({ path, addedAt: new Date().toISOString() });
		void this.plugin.saveSettings();
		this.updateBadges();
		if (this.savedPanelEl.style.display !== "none") this.renderSavedPanel();
	}

	/**
	 * 明确「取消收藏」（2026-10-06）。toggleFavorite 是盲切，调用方必须先 isFav 判断；
	 * 反馈菜单里已经有"当前是否已收藏"的状态了，再用盲切容易在竞态下反向。
	 */
	private removeFavorite(path: string): void {
		const notes = this.plugin.settings.favoriteNotes;
		const idx = notes.findIndex((f) => f.path === path);
		if (idx < 0) return;
		notes.splice(idx, 1);
		void this.plugin.saveSettings();
		this.updateBadges();
		if (this.savedPanelEl.style.display !== "none") this.renderSavedPanel();
	}

	/** 收藏当前搜索式（关键词 + 匹配模式 + 筛选 chip），命名后存入设置。 */
	private async saveCurrentSearch(): Promise<void> {
		const q = this.query.trim();
		if (!q && !this.chips.length) {
			new Notice("请先输入关键词或添加筛选条件");
			return;
		}
		const name = await new PromptModal(
			this.app,
			"收藏此搜索",
			"给这个搜索式起个名字",
			q || "未命名搜索",
		).ask();
		if (name === null) return;
		const entry: SavedSearch = {
			id: `ss-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
			name: name || q || "未命名搜索",
			query: this.query,
			mode: this.mode,
			chips: this.chips.map((c) => ({ ...c })),
			any: flattenLeaves(this.rows).filter((t) => !t.not && t.connector === "or").map((t) => t.text),
			none: flattenLeaves(this.rows).filter((t) => t.not).map((t) => t.text),
			expr: this.buildExpr(),
			fullScope: this.fullScope,
		};
		this.plugin.settings.savedSearches.push(entry);
		await this.plugin.saveSettings();
		this.updateBadges();
		new Notice(`已收藏搜索：${entry.name}`);
		if (this.savedPanelEl.style.display !== "none") this.renderSavedPanel();
	}

	/** 收藏夹打开时才重绘。 */
	private refreshSavedIfOpen(): void {
		if (this.savedPanelEl.style.display !== "none") this.renderSavedPanel();
	}

	/** 路径是否仍存在（用于标记「已失效」）。 */
	private pathExists(p: string): boolean {
		return !!this.app.vault.getAbstractFileByPath(p);
	}

	/**
	 * 「你的判断」统计页（2026-10-06）。
	 *
	 * 核心不是炫数字，而是回答一个用户自己察觉不到的问题：
	 * **「我判过不相关的，后来有多少又收藏了？」** —— 这个数越高，说明
	 * 当次检索的噪音越大（第一次根本没搜到你真正要的东西，只能靠"翻垃圾堆"找到）。
	 * 所以它被放在最上面当结论句，而不是埋在六个数字里。
	 */
	private renderFeedbackStats(body: HTMLElement, st: FeedbackStats): void {
		// 结论句：判断偏差
		if (st.unrelated > 0) {
			const rate = Math.round((st.laterStarred / st.unrelated) * 100);
			const verdict =
				st.laterStarred === 0
					? "没有误判 —— 判为不相关的都没再收藏过"
					: `有 ${st.laterStarred} 篇判过「不相关」却又收藏了（占 ${rate}%）—— 这些查询的噪音偏大，值得换个关键词再搜一次`;
			const head = body.createDiv({ cls: "vc-search-fbstat-head" });
			head.createSpan({ text: verdict });
		} else {
			body.createDiv({
				cls: "vc-search-fbstat-head",
				text: "还没有判过「不相关」。在结果卡的「⋯」里可以给每条打分。",
			});
		}

		// 两组数字：留存（全局） / 相关性（限本次检索）
		const grid = body.createDiv({ cls: "vc-search-fbstat-grid" });
		const cell = (label: string, value: number, hint?: string) => {
			const c = grid.createDiv({ cls: "vc-search-fbstat-cell" });
			c.createDiv({ cls: "vc-search-fbstat-val", text: String(value) });
			c.createDiv({ cls: "vc-search-fbstat-lbl", text: label });
			if (hint) c.createDiv({ cls: "vc-search-fbstat-hint", text: hint });
		};
		cell("置顶", st.pinned, "对所有搜索生效");
		cell("收藏", st.starred, "对所有搜索生效");
		cell("稍后处理", st.later, "对所有搜索生效");
		cell("判为相关", st.related, "仅你搜过的那次");
		cell("判为不相关", st.unrelated, "仅你搜过的那次");
		cell("已评价", st.judged, "去重后的笔记数");

		const tip = body.createDiv({ cls: "vc-search-fbstat-tip" });
		tip.createSpan({
			text:
				"「相关 / 不相关」只对**你搜的那一次**生效（换个关键词就失效），" +
				"因为同一篇笔记在不同查询下相关性不同。",
		});

		// 维护入口：数据只增不减会涨到上限（2000 条）后开始淘汰最早的，
		// 用户需要知道存在这件事、以及怎么清。破坏性操作 → 走确认弹窗。
		if (st.judged > 0) {
			const row = body.createDiv({ cls: "vc-search-fbstat-actions" });
			const clr = row.createEl("button", {
				cls: "vc-search-ghostbtn",
				text: "清空全部评价",
			});
			clr.title = "删除所有置顶 / 收藏 / 稍后处理 / 相关 / 不相关记录（收藏夹里的笔记保留）";
			clr.addEventListener("click", () => {
				void confirmAction(
					this.app,
					`将删除 ${st.judged} 篇笔记的全部评价记录（置顶 / 收藏 / 稍后处理 / 相关 / 不相关）。\n\n` +
						"收藏夹里的笔记不会被删除（那是另一份数据）。清空后排序回到「标题命中 → 修改时间」。",
					{ title: "清空全部搜索评价？", confirmText: "清空", cancelText: "取消" },
				).then((ok) => {
					if (!ok) return;
					this.plugin.settings.searchFeedback = [];
					void this.plugin.saveSettings();
					this.savedTab = "search";
					this.renderSavedPanel();
					new Notice("已清空全部搜索评价（收藏夹里的笔记保留）");
				});
			});
		}
	}

	/** 渲染收藏夹：三个分页签（搜索式 / 笔记 / 你的判断）。 */
	private renderSavedPanel(): void {
		const p = this.savedPanelEl;
		p.empty();
		const ss = this.plugin.settings.savedSearches;
		const favs = this.plugin.settings.favoriteNotes;
		const st = feedbackStats(this.feedbackList);

		const tabs = p.createDiv({ cls: "vc-search-tabs" });
		const mkTab = (key: "search" | "note" | "stats", label: string) => {
			const b = tabs.createEl("button", { cls: "vc-search-tab", text: label });
			b.dataset.tab = key;
			b.classList.toggle("is-active", this.savedTab === key);
			b.addEventListener("click", () => {
				this.savedTab = key;
				this.renderSavedPanel();
			});
		};
		mkTab("search", `收藏的搜索式（${ss.length}）`);
		mkTab("note", `收藏的笔记（${favs.length}）`);
		// 有评价才显示第三个页签：全是 0 的统计页没有信息量
		if (st.judged > 0) mkTab("stats", "你的判断");

		const body = p.createDiv({ cls: "vc-search-tabbody" });
		if (this.savedTab === "stats") {
			this.renderFeedbackStats(body, st);
			return;
		}
		if (this.savedTab === "search") {
			if (!ss.length) {
				body.createDiv({
					cls: "vc-search-saved-empty",
					text: "还没有收藏的搜索。搜索后点「☆ 收藏此搜索」即可保存。",
				});
				return;
			}
			for (const s of ss) {
				const row = body.createDiv({ cls: "vc-search-saved-row" });
				const label = row.createEl("button", { cls: "vc-search-saved-name", text: s.name });
				const summary = s.query ? `「${s.query}」` : "（无关键词）";
				label.title =
					`关键词：${s.query || "（无）"}\n模式：${s.mode}` +
					`\n筛选：${s.chips.length ? s.chips.map(describeChip).join("，") : "无"}`;
				// ③ 收藏搜索式里的文件夹若已不存在，标「⚠」
				const badPaths = s.chips.filter((c) => c.kind === "path" && !this.pathExists(c.value));
				if (badPaths.length) {
					row.addClass("is-missing");
					row.createSpan({
						cls: "vc-search-saved-warn",
						text: "⚠",
						title: `文件夹已失效：${badPaths.map((c) => c.value).join("、")}`,
					});
				}
				// 名称右侧给一行灰色摘要（关键词 + 模式 + 筛选数）
				row.createSpan({
					cls: "vc-search-saved-sum",
					text: `${summary} · ${s.chips.length ? `${s.chips.length} 条件` : "无条件"}`,
				});
				label.addEventListener("click", () => this.restoreSaved(s));
				const del = row.createEl("button", { cls: "vc-search-saved-del", text: "✕" });
				del.title = "删除该收藏搜索";
				del.addEventListener("click", () => {
					this.plugin.settings.savedSearches = this.plugin.settings.savedSearches.filter(
						(x) => x.id !== s.id,
					);
					void this.plugin.saveSettings();
					this.updateBadges();
					this.renderSavedPanel();
				});
			}
			return;
		}

		// 笔记分页签
		if (!favs.length) {
			body.createDiv({
				cls: "vc-search-saved-empty",
				text: "还没有收藏的笔记。在结果卡片上点 ☆ 即可收藏。",
			});
			return;
		}
		// ② 失效收藏（笔记已删除 / 路径未同步）→ 标「已失效」并提供一键清理
		const dead = favs.filter((f) => !this.pathExists(f.path));
		if (dead.length) {
			const clean = body.createEl("button", {
				cls: "vc-search-saved-clean",
				text: `清理 ${dead.length} 条失效收藏`,
			});
			clean.title = "移除路径已失效的收藏（笔记已删除或改名未同步）";
			clean.addEventListener("click", () => {
				const paths = new Set(dead.map((d) => d.path));
				this.plugin.settings.favoriteNotes = this.plugin.settings.favoriteNotes.filter(
					(x) => !paths.has(x.path),
				);
				void this.plugin.saveSettings();
				this.updateBadges();
				this.renderSavedPanel();
				new Notice(`已清理 ${dead.length} 条失效收藏`);
			});
		}
		for (const f of favs) {
			const file = this.app.vault.getAbstractFileByPath(f.path);
			const ok = this.pathExists(f.path);
			const name = ok && file ? (file as TFile).basename : f.path;
			const row = body.createDiv({ cls: "vc-search-saved-row" + (ok ? "" : " is-missing") });
			const label = row.createEl("button", {
				cls: "vc-search-saved-name",
				text: ok ? name : `⚠ ${name}（已失效）`,
			});
			label.title = f.path;
			row.createSpan({
				cls: "vc-search-saved-sum",
				text: ok && file ? ((file as TFile).parent?.path || "/") : "（文件已不存在）",
			});
			label.addEventListener("click", () => {
				const f2 = this.app.vault.getAbstractFileByPath(f.path);
				if (f2 instanceof TFile) void this.app.workspace.getLeaf("tab").openFile(f2);
				else new Notice("该笔记已不存在，可点「清理失效收藏」移除");
			});
			const del = row.createEl("button", { cls: "vc-search-saved-del", text: "✕" });
			del.title = "取消收藏";
			del.addEventListener("click", () => {
				this.plugin.settings.favoriteNotes = this.plugin.settings.favoriteNotes.filter(
					(x) => x.path !== f.path,
				);
				void this.plugin.saveSettings();
				this.updateBadges();
				this.renderSavedPanel();
			});
		}
	}

	/** 恢复一个收藏的搜索式（回填关键词/模式/筛选并立即搜索）。 */
	private restoreSaved(s: SavedSearch): void {
		this.query = s.query;
		this.mode = s.mode;
		this.fullScope = s.fullScope ?? false;
		this.chips = s.chips.map((c) => ({ ...c }));
		this.rows = s.expr
			? rowsFromExpr(s.expr)
			: this.rowsFromFlat(this.currentTerms(), s.any ?? [], s.none ?? []);
		this.selectedRowId = null;
		this.inputEl.value = s.query;
		this.updateClearBtn();
		this.syncModeButtons();
		this.updateBadges();
		this.buildFilterPanel();
		this.renderTags();
		this.renderRows();
		this.renderChips();
		this.updateExplain();
		void this.run();
	}

	/** 清空全部输入（关键词 + 条件行 + 筛选）；可撤销。 */
	private clearAll(): void {
		this.pushUndo();
		this.query = "";
		this.inputEl.value = "";
		this.rows = [];
		this.multiSel.clear();
		this.rowSel.clear();
		this.chips = [];
		this.tagMulti = false;
		this.rowMulti = false;
		this.selectedRowId = null;
		this.tagActionEl.style.display = "none";
		this.updateClearBtn();
		this.renderTags();
		this.renderRows();
		this.renderChips();
		this.buildFilterPanel();
		this.updateBadges();
		this.updateExplain();
		void this.run();
	}

	/** 按当前格式生成一条引用文本（wiki / path / md）。 */
	private linkText(file: TFile): string {
		const fmt = (this.plugin.settings.copyFormat ?? "wiki") as CopyFormat;
		if (fmt === "path") return file.path;
		if (fmt === "md") return `[${file.basename}](${encodeURI(file.path)})`;
		return `[[${file.basename}]]`;
	}

	private copyAll(): void {
		if (!this.matches.length) {
			new Notice("没有可复制的结果");
			return;
		}
		const scope = (this.plugin.settings.copyScope ?? "all") as CopyScope;
		const list =
			scope === "visible"
				? this.matches.slice(0, Math.min(this.visible, this.matches.length))
				: this.matches;
		const md = list.map((m) => `- ${this.linkText(m.file)}`).join("\n");
		void navigator.clipboard?.writeText(md);
		new Notice(`已复制 ${list.length} 条（${scope === "visible" ? "当前可见" : "全部命中"}）`);
	}

	// ─────────────────────────── 缓存 ───────────────────────────

	/**
	 * 载入落盘缓存 → 后台补齐未缓存的文件 → 落盘。
	 * 只在用户还没输入时改写状态栏，避免打断搜索反馈。
	 */
	private async warmUp(): Promise<void> {
		if (this.cacheLoaded) return;
		this.cacheLoaded = true;
		const t0 = Date.now();
		const saved = await loadSearchCache(this.app.vault.adapter);
		const live = new Map(this.app.vault.getMarkdownFiles().map((f) => [f.path, f]));

		let hit = 0;
		for (const [path, entry] of Object.entries(saved)) {
			const f = live.get(path);
			if (!f || !Array.isArray(entry)) continue;
			const [mtime, content] = entry as [number, string];
			if (typeof content !== "string") continue;
			// mtime 不一致 = 文件已改动，丢弃（增量补读会重新拉）
			if (f.stat.mtime !== mtime) continue;
			if (content.length > MAX_FILE_CHARS) continue;
			sharedCache.set(path, mtime, content);
			hit++;
		}

		if (hit && !this.query) {
			this.statusEl.textContent =
				`已载入缓存 ${hit} 篇（${((Date.now() - t0) / 1000).toFixed(1)}s），正在后台补齐…`;
		}
		const filled = await this.fillMissing();
		// 01-7：只有确实补到新内容才写盘；缓存已最新时不再重新压缩整库。
		if (filled > 0) void this.persist();
		if (!this.query) {
			this.statusEl.textContent = hit
				? `缓存就绪（命中 ${hit} 篇 + 补齐 ${filled} 篇），现在搜索会很快。`
				: `已建立缓存 ${filled} 篇，现在搜索会很快。`;
		}
	}

	/** 补齐"缓存里没有或已过期"的文件（按 mtime 增量，不重复读未改动的）。 */
	private async fillMissing(): Promise<number> {
		const files = applyBookshelfScope(
			this.app.vault.getMarkdownFiles(),
			undefined,
			this.plugin.settings.ignoreFolders,
		).slice(0, MAX_DOCS);
		let filled = 0;
		for (let i = 0; i < files.length; i += READ_CONCURRENCY) {
			const slice = files
				.slice(i, i + READ_CONCURRENCY)
				.filter((f) => sharedCache.get(f.path, f.stat.mtime) === null);
			if (!slice.length) continue;
			const texts = await Promise.all(
				slice.map(async (f) => {
					try {
						return await this.app.vault.cachedRead(f);
					} catch {
						return null;
					}
				}),
			);
			for (let k = 0; k < slice.length; k++) {
				const t = texts[k];
				if (t === null || t.length > MAX_FILE_CHARS) continue;
				sharedCache.set(slice[k].path, slice[k].stat.mtime, t);
				filled++;
			}
		}
		return filled;
	}

	/** 落盘（顺序读一个大文件，远快于逐个读上千个小文件）。 */
	private async persist(): Promise<void> {
		const rec: Record<string, [number, string]> = {};
		for (const e of sharedCache.entries()) rec[e.path] = [e.mtime, e.content];
		const ok = await saveSearchCache(this.app.vault.adapter, rec);
		if (!ok && !this.query) {
			this.statusEl.textContent = "缓存写入失败（不影响搜索，只是下次会重新读取）";
		}
	}
}

function newChipId(kind: FilterKind): string {
	return `${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}
