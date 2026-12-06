// 增量导出 · 暂存区（常驻视图，照 git index / staging area 思路）。
//
// 与 export-staging-modal.ts（临时弹窗）共享同一套内核逻辑（computeStaged / advanceBaseline /
// clearStaging / saveExcluded 等纯函数），但作为常驻视图做了进一步打磨：
//   - 顶部汇总卡（新增 / 修改 / 改名 / 已删除 / 净字数 / 已选），一眼看清本次增量规模；
//   - 搜索 + 状态筛选 + 排序（时间 / 路径 / 净字数）；
//   - 行内展开 diff 预览（基线版本 → 当前版本），无需双栏也能精细比对；
//   - 自动刷新：库内变动（编辑 / 删除 / 改名）后防抖重算，暂存区始终反映「自上次导出以来」；
//   - 导出 ZIP 增量 / Markdown 单文件增量、重置勾选、清空暂存，与弹窗行为一致；
//   - 顶部「在弹窗中打开」可随时切回熟悉的双栏弹窗。
//
// 视觉策略与 incomplete-notes-view 一致：vis() 走 !important 锁视觉属性，lay() 不加 important
// 以兼容移动端 @media 覆写布局属性。

import {
	ItemView,
	WorkspaceLeaf,
	Notice,
	setIcon,
	TFile,
	debounce,
} from "obsidian";
import { iconBtn, ICON_EXPAND_ALL, ICON_COLLAPSE_ALL } from "../ui/icon-button";
import type VaultChangelog from "../main";
import type { ChangeStatus } from "../models";
import {
	StagingState,
	StagedItem,
	computeStaged,
	advanceBaseline,
	clearStaging,
	resetExcluded,
	saveExcluded,
	exportableItems,
	shiftBaselineTo,
	isoDaysAgo,
} from "../ui/export-staging";
import { exportStagedZip, exportStagedMarkdown, statusLabel } from "../ui/export-incremental";
import { buildYearMonthTree, type TimeEntry, type YearNode, type MonthNode, type DayNode } from "../core/time-bucket";
import { renderDiffLite, renderPlainText } from "../ui/diff-view";
import { confirmAction } from "../ui/confirm";
import { errorBanner } from "../ui/dom";
import { logError } from "../ui/error-log-panel";
import { fmtCount } from "../ui/components";
import type { ExportRecord } from "../ui/export-zip";
import type { ImportantDate } from "../settings";
import { resolveSelectAll, computeExcluded, pickedStat } from "../core/staging-selection";
import {
	rangeOf,
	matchImportant,
	colorForIndex,
	activityRatio,
	ACTIVE_WINDOW_DAYS,
} from "../ui/important-dates";
import { ImportantDatesModal } from "../ui/important-dates-modal";
import { getNoteWordCount } from "../reading-status";
import { ExportRecordsModal } from "../ui/export-records-modal";
import { SEMANTIC_COLOR } from "../ui/semantic-colors";
import { buildHeaderCard, type HeaderCardHandle } from "../ui/header-card";
import { buildHeaderButton } from "../ui/view-header";
import {
	buildStagedExportPreview,
	confirmExport,
	exportReceiptText,
	baselineLabel,
} from "../ui/export-confirm";
import type { MoreMenuItem } from "../ui/more-menu";
import { swallow } from '../core/swallow'

export const STAGING_VIEW_TYPE = "vault-changelog-staging";

/** BH-27：时间轴上就地展开时最多列多少个文件（再多提示去「查看全部」）。 */
const EXPORT_FILES_SHOWN = 30;

/** 导出记录的身份键：同一秒可能连点两次导出，故带上范围与数量。 */
function exportRecordKey(rec: ExportRecord): string {
	return `${rec.at}|${rec.from}|${rec.to}|${rec.count}`;
}

// ── 内联样式助手：驼峰 → kebab（详见 incomplete-notes-view 注释，setProperty 只认 kebab）──
function toKebab(key: string): string {
	return key.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
}
function vis(el: HTMLElement, props: Record<string, string>): void {
	for (const k in props) el.style.setProperty(toKebab(k), props[k], "important");
}
function lay(el: HTMLElement, props: Record<string, string>): void {
	for (const k in props) el.style.setProperty(toKebab(k), props[k]);
}

/** 把 TimeEntry.createdAt（string|number|null|undefined）归一为毫秒；不可解析返回 null。 */
function toMs(v: string | number | null | undefined): number | null {
	if (v == null) return null;
	const n = typeof v === "number" ? v : Date.parse(v);
	return Number.isNaN(n) ? null : n;
}

type FilterKind = "all" | "added" | "modified" | "renamed" | "deleted";
type SortKey = "time-desc" | "path-asc" | "net-desc";

/**
 * 同一个容器的两种查看口径（**不是一个组件塞两种状态机**）：
 * - `incremental`＝原本的导出暂存队列（勾选 / diff / 导出 / 清空）；
 * - `date`＝按年月虚拟分组浏览笔记（只读导航，走 `core/time-bucket`）。
 */
type StagingMode = "incremental" | "date";
/** 「未知时间」分组标签（真实 key 是 `__unknown__`，这里换成用户可读文案）。 */
const UNKNOWN_LABEL = "未知时间";

// `label` 用于列表分组标题（带 emoji，扫读时一眼分辨）；
// `short` 用于筛选 chips —— **按钮里不写解释性括号**（「已删除（不进导出包）」这种长标签
// 会把一排等宽 chips 撑成三长两短，是「胶囊乱堆」最直接的成因），说明改放 title。
const GROUPS: { key: Exclude<FilterKind, "all">; label: string; short: string; icon: string; tone: "grow" | "warm" | "calm" | "mute" }[] = [
	{ key: "added", label: "新增", short: "新增", icon: "file-plus", tone: "grow" },
	{ key: "modified", label: "修改", short: "修改", icon: "pencil", tone: "warm" },
	{ key: "renamed", label: "改名", short: "改名", icon: "arrow-left-right", tone: "calm" },
	{ key: "deleted", label: "已删除", short: "已删除", icon: "trash-2", tone: "mute" },
];

/** 详情里默认露出的差异行数（超出给「展开全部」）。40 行 ≈ 手机上两屏的一半。 */
const PREVIEW_DIFF_LIMIT = 40;

function shortName(path: string): string {
	return path.replace(/\.md$/i, "").split("/").pop() ?? path;
}
function netText(it: StagedItem): string {
	if (it.status === "renamed") return "—（改名）";
	const n = it.netWords;
	if (!n) return "±0 字";
	return `${n > 0 ? "+" : ""}${n} 字`;
}
function stampOf(iso: string): string {
	return iso.slice(0, 16).replace("T", " ");
}

// ── 模糊日期分割线（增量档 · 仅「最新优先」排序）──────────────────
// 几百项平铺难以扫读：按「末态版本时间」相对今天分桶，组内跨桶时插一条分割线。
// 只在 time-desc 下启用——其余排序里时间乱序，分割线会反复回跳，反而添乱。
export type StagingDateBucket = "today" | "yesterday" | "week" | "month" | "older";

/** 桶顺序 = 列表出现顺序（新的在前）；labels 与 key 一一对应，供渲染与单测共用。 */
export const STAGING_DATE_BUCKETS: { key: StagingDateBucket; label: string }[] = [
	{ key: "today", label: "今天" },
	{ key: "yesterday", label: "昨天" },
	{ key: "week", label: "一周内" },
	{ key: "month", label: "一个月内" },
	{ key: "older", label: "一个月前" },
];

/** ISO 时间 → 模糊日期桶。按**本地**日历日切（跨零点才算昨天，与 time-bucket 时区铁律同口径）；
 *  解析失败归入「一个月前」（老数据沉底）；未来的时间归入今天（容许秒级钟差）。 */
export function stagingDateBucket(iso: string, now = Date.now()): StagingDateBucket {
	const t = Date.parse(iso);
	if (Number.isNaN(t)) return "older";
	const startOfDay = (ms: number): number => {
		const d = new Date(ms);
		return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
	};
	const diffDays = Math.floor((startOfDay(now) - startOfDay(t)) / 86400000);
	if (diffDays <= 0) return "today";
	if (diffDays === 1) return "yesterday";
	if (diffDays < 7) return "week";
	if (diffDays < 30) return "month";
	return "older";
}

export class StagingView extends ItemView {
	plugin: VaultChangelog;
	private state: StagingState = { baselineAt: "", baseline: {}, excluded: [] };
	private items: StagedItem[] = [];
	private selected = new Set<string>();
	private filter: FilterKind = "all";
	private query = "";
	private sort: SortKey = "time-desc";
	private activePath: string | null = null;
	/** 增量档「模糊日期分组」（今天/昨天/一周内/…）的折叠态：key = StagingDateBucket。
	 *  与「按日期」档时间树的 dateCollapsed 同构——几百项平铺难扫读，允许把老桶折叠起来。 */
	private bucketCollapsed = new Set<StagingDateBucket>();

	private closed = false;
	private isRendering = false;
	private pendingRender = false;
	private refreshDebounced = debounce(() => this.render(true), 1000);
	private fullDebounced = debounce(() => this.render(true), 1000);

	private listEl: HTMLElement | null = null;
	/** 列表卡本体 / 卡头 / 卡头里的「共 N 项」（卡片化后卡头固定在滚动区之外）。 */
	private listCardEl: HTMLElement | null = null;
	private listHeadEl: HTMLElement | null = null;
	private listCountEl: HTMLElement | null = null;
	private pickedNumEl: HTMLElement | null = null;
	/** 列表卡脚里的「已勾选 M/N」（与概览卡分开引用，以前被同一个字段抢占导致概览数字不更新）。 */
	private footPickedEl: HTMLElement | null = null;
	/** 预览模式：默认只差异；「全文」是用户主动切换的备选（会话内保持）。 */
	private previewMode: "diff" | "full" = "diff";
	private exportBtns: HTMLButtonElement[] = [];
	/** 当前打开的「⋯ / 导出▾」浮层菜单（同时只存在一个）。 */
	private menuEl: HTMLElement | null = null;
	private menuCleanup: (() => void) | null = null;
	private readyPoll: number | null = null;

	// ── 「按日期」档（时间树）状态 ──
	private mode: StagingMode = "incremental";
	private dateTree: YearNode[] = [];
	/** 折叠节点 key：`y:2026` / `m:2026-09` */
	private dateCollapsed = new Set<string>();
	private dateLoaded = false;
	/** 概览区（六张统计卡）是否收起：由 renderDom 从落盘设置同步（settings.staging.summaryCollapsed） */
	private summaryCollapsed = false;
	/**
	 * 2026-11-17：筛选区（搜索 / 状态 chips / 排序）是否收起。
	 * 会话内状态、不落盘：收起只为「这一会儿想多选几条」腾出列表高度，
	 * 重开视图仍回到展开态，避免用户以为筛选项丢了。
	 */
	private filterCollapsed = false;
	/** 头部卡句柄（2026-11-02）：勾选变化时用它同步卡头摘要里的「已勾选」，不必整树重渲。 */
	private headCard: HeaderCardHandle | null = null;
	private dateLoading = false;
	/** 时间口径说明（用什么数据算出来的，摆在树顶部给用户看） */
	private dateSourceNote = "";
	/** path → 创建时间(ms)：供「重要日期」命中与活跃度计算复用（避免重复统计） */
	private dateEntries = new Map<string, number>();
	/** 命中重要日期的文件 → 竖条颜色（渲染期填充） */
	private dateColorByPath = new Map<string, string>();
	/** 命中重要日期的文件 → 备注名（用于 hover 提示） */
	private dateLabelByPath = new Map<string, string>();
	/** path → 字数（frontmatter `words` 优先，否则按体积粗估），供日期档文件夹/文件汇总 */
	private dateWords = new Map<string, number>();
	/** 顶部「导出时间轴」区块是否折叠 */
	private exportTimelineCollapsed = false;
	/** 时间轴内「按导出日期」分组的折叠态：key = 导出日期(YYYY-MM-DD) */
	private exportGroupsCollapsed = new Set<string>();
	/** 时间线顶部「未导出（暂存）」节点是否展开（git 里的 uncommitted 层）。 */
	private stagedNodeOpen = false;
	/** 时间轴里就地展开「这次导出了哪些文件」的记录 key（BH-27）。 */
	private expandedExports = new Set<string>();

	constructor(leaf: WorkspaceLeaf, plugin: VaultChangelog) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return STAGING_VIEW_TYPE;
	}
	getDisplayText(): string {
		return "增量导出 · 暂存区";
	}
	getIcon(): string {
		return "layers";
	}

	async onOpen(): Promise<void> {
		this.closed = false;
		// 库内变动：编辑（内容/元数据）→ 增量重算；结构变动（删除/改名）→ 同样重算
		this.registerEvent(this.app.metadataCache.on("changed", (_f) => this.refreshDebounced()));
		this.registerEvent(this.app.vault.on("delete", () => this.fullDebounced()));
		this.registerEvent(this.app.vault.on("rename", () => this.fullDebounced()));
		await this.render(true);
	}

	async onClose(): Promise<void> {
		this.closed = true;
		this.stopReadyPoll();
		this.contentEl.empty();
	}

	/** 后端未就绪时的轻量轮询：每 1.5s 探测，一旦 changeSource 就绪即自动补一次渲染。 */
	private startReadyPoll(): void {
		if (this.closed || this.readyPoll !== null) return;
		this.readyPoll = window.setInterval(() => {
			if (this.closed) {
				this.stopReadyPoll();
				return;
			}
			if (this.src) {
				this.stopReadyPoll();
				void this.render(true);
			}
		}, 1500);
	}
	private stopReadyPoll(): void {
		if (this.readyPoll !== null) {
			window.clearInterval(this.readyPoll);
			this.readyPoll = null;
		}
	}

	/** 公开刷新（命令 / 内部交互触发）。 */
	refresh(): void {
		// 日期档要真的重算（DM 变了 / 新建了笔记），增量档沿用原来的重算入口
		if (this.mode === "date") {
			void this.loadDateTree();
			return;
		}
		void this.render(true);
	}

	// ── 数据 ────────────────────────────────────────────────
	private get store() {
		return this.plugin.staging;
	}
	private get src() {
		return this.plugin.changeSource;
	}

	private async loadData(): Promise<void> {
		const src = this.src;
		this.items = [];
		this.selected = new Set();
		if (!src) return; // 后端未就绪：renderDom 给出提示
		this.state = await this.store.load();
		this.items = await computeStaged(src, this.state);
		const excluded = new Set(this.state.excluded);
		this.selected = new Set(
			exportableItems(this.items).map((i) => i.path).filter((p) => !excluded.has(p)),
		);
		if (this.activePath && !this.items.some((i) => i.path === this.activePath)) this.activePath = null;
	}

	private async render(compute: boolean): Promise<void> {
		if (this.closed) return;
		if (this.isRendering) {
			this.pendingRender = true;
			return;
		}
		this.isRendering = true;
		try {
			if (compute) await this.loadData();
			this.renderDom();
		} catch (e) {
			logError("[VaultChangelog] 暂存区视图渲染失败", e instanceof Error ? e.message : String(e));
			this.contentEl.empty();
			errorBanner(this.contentEl, {
				message: "暂存区视图出错：" + (e instanceof Error ? e.message : String(e)),
				retry: () => this.refresh(),
			});
		} finally {
			this.isRendering = false;
			if (this.pendingRender) {
				this.pendingRender = false;
				void this.render(true);
			}
		}
	}

	// ── 渲染 ────────────────────────────────────────────────
	private renderDom(): void {
		this.contentEl.empty();
		// 清掉指向上一轮 DOM 的引用：否则重渲染窗口期内（筛选输入 / 勾选）会往已脱离文档的节点写。
		this.listEl = null;
		this.listCardEl = null;
		this.listHeadEl = null;
		this.listCountEl = null;
		// 概览收起态以落盘设置为准（箭头切换后立即写回），保证「重渲染 / 重开视图」表现一致
		this.summaryCollapsed = this.plugin.settings.staging?.summaryCollapsed === true;
		const root = this.contentEl.createDiv();
		// 类名供 styles.css 的移动端覆写使用：lay() 故意不加 !important，故 @media 里可压过这些内联布局
		root.addClass("vc-staging-root");
		// 卡片化（2026-10-21）：整屏由**若干张布局卡**（vc-panel）组成 —— 状态 / 时间轴 / 筛选 / 概览 / 列表。
		// 改造前七段全部靠 1px border-bottom 排队，是「文档分段」模型：控件没有容器、层级只靠一条线，
		// 所以看起来像「裸控件平铺」。padding 与 gap 放在根上，而不是每张卡上，
		// 这样卡片自己永远是「边框 + 圆角 + 零外边距」，移动端 @media 只需收紧一个数字。
		lay(root, {
			display: "flex", flexDirection: "column", height: "100%", overflow: "hidden",
			minWidth: "0", padding: "8px", gap: "8px",
		});
		vis(root, { background: "var(--background-primary)" });

		if (!this.src) {
			const tip = root.createDiv();
			lay(tip, { padding: "20px 14px" });
			vis(tip, { color: "var(--text-muted)", fontSize: "13px", textAlign: "center", lineHeight: "1.6" });
			tip.textContent = "后端未就绪，暂存区暂不可用。正在等待后端就绪，就绪后本视图会自动刷新…";
			this.startReadyPoll();
			return;
		}

		this.renderHeader(root);
		this.renderBaselineNote(root);
		this.renderExportTimeline(root);
		// 「口径切换（按增量 / 按日期）」与「筛选 / 排序 / 批量勾选」同属一个问题：**我要看哪些内容**。
		// 所以它们共用同一张筛选卡：头部 segmented 决定口径，下方决定范围与顺序。
		// 2026-11-17：搜索/chips/排序整块可收起，收起后列表立刻多出约三行的高度。
		const filterCard = root.createDiv({ cls: "vc-panel vc-staging-filter" });
		const filterHead = filterCard.createDiv({ cls: "vc-staging-filter-head" });
		this.renderModeSwitch(filterHead);
		const filterToggle = filterHead.createEl("button", {
			cls: "vc-stg-filter-toggle",
			text: this.filterCollapsed ? "显示筛选" : "收起筛选",
		});
		filterToggle.type = "button";
		filterToggle.title = this.filterCollapsed
			? "展开搜索 / 状态 / 排序（当前的筛选条件不会丢）"
			: "收起筛选控件，把高度还给变更列表";
		filterToggle.addEventListener("click", () => {
			this.filterCollapsed = !this.filterCollapsed;
			this.renderDom();
		});
		// 两种口径共用同一个容器，但**各走各的渲染分支**：浏览树没有勾选/diff/导出那套状态机
		if (this.mode === "date") {
			this.renderDateTree(root);
			return;
		}
		if (!this.filterCollapsed) this.renderToolbar(filterCard);
		// 六格统计已并入头部卡体（renderHeader 里 buildBody），不再单独占一张卡
		this.renderList(root);
		this.renderFoot(root);
	}

	/**
	 * 顶部「导出时间轴」区块（两种模式都显示）：
	 *  - 显示「上次导出时间」与累计导出次数；
	 *  - 按**导出日期**把记录折叠分组（git log 那种按天归并），每组可展开看当天的各次导出区间；
	 *  - 「查看全部」打开 ExportRecordsModal（含归档文件清单）。
	 */
	private renderExportTimeline(root: HTMLElement): void {
		const section = root.createDiv({ cls: "vc-panel vc-staging-timeline" });
		const head = section.createDiv({ cls: "vc-panel-head" });
		// 2026-11-17：去掉 emoji，与其余卡片统一用 Lucide icon / 纯文字，避免跨平台字体渲染不一致。
		const title = head.createSpan({ text: "导出时间轴" });
		vis(title, { fontSize: "12.5px", fontWeight: "600", color: "var(--text-normal)" });

		const history = this.plugin.exportHistory?.getAll() ?? [];
		const last = history[0];
		const lastEl = head.createSpan({
			text: last ? `上次导出：${last.at.slice(0, 16).replace("T", " ")}` : "上次导出：暂无",
		});
		vis(lastEl, { fontSize: "11px", color: "var(--text-muted)" });
		if (history.length) {
			const cntSpan = head.createSpan({ text: `· ${history.length} 次` });
			vis(cntSpan, { fontSize: "11px", color: "var(--text-faint)" });
		}

		const headRight = head.createDiv({ cls: "vc-panel-actions" });
		if (history.length) {
			const allBtn = headRight.createEl("button", { text: "查看全部 →", cls: "vc-panel-action" });
			allBtn.addEventListener("click", () => new ExportRecordsModal(this.app, history as ExportRecord[]).open());
		}
		const toggle = headRight.createEl("button", {
			text: this.exportTimelineCollapsed ? "展开" : "收起",
			cls: "vc-panel-action",
		});
		toggle.addEventListener("click", () => {
			this.exportTimelineCollapsed = !this.exportTimelineCollapsed;
			this.renderDom();
		});

		if (this.exportTimelineCollapsed) return;
		// 2026-11-17：没有历史时不再展开一整块「暂无导出记录」空体。
		// 卡头已经写明「上次导出：暂无」，空体只是把下面的列表白白往下推一行。
		if (!history.length) return;

		const body = section.createDiv({ cls: "vc-panel-body vc-staging-tl-body" });
		lay(body, { display: "flex", flexDirection: "column", gap: "2px" });
		vis(body, { maxHeight: "220px", overflowY: "auto" });

		// ── 顶部节点：「未导出（暂存）」＝ git 里的 uncommitted changes ──
		// 实心圆点表示「还没提交（导出）」，下方导出记录用空心圆点表示已提交。
		const stagedCounts = { added: 0, modified: 0, renamed: 0, deleted: 0 };
		let stagedNet = 0;
		for (const it of this.items) {
			if (it.status in stagedCounts) stagedCounts[it.status as keyof typeof stagedCounts]++;
			stagedNet += it.netWords ?? 0;
		}
		const stagedTotal = this.items.length;
		const sHead = body.createDiv();
		lay(sHead, {
			display: "flex", alignItems: "center", gap: "6px", cursor: "pointer",
			padding: "3px 2px", borderRadius: "6px", flexWrap: "wrap",
		});
		const sDot = sHead.createSpan({ text: "●" });
		vis(sDot, {
			fontSize: "10px", flexShrink: "0",
			color: stagedTotal ? "var(--vc-moss)" : "var(--text-faint)",
		});
		const sTitle = sHead.createSpan({
			text: stagedTotal ? `未导出（暂存）· ${stagedTotal} 项` : "未导出（暂存）· 暂无",
		});
		vis(sTitle, { fontSize: "11.5px", fontWeight: "600", color: "var(--text-normal)" });
		if (stagedTotal) {
			const seg: string[] = [];
			if (stagedCounts.added) seg.push(`新增 ${stagedCounts.added}`);
			if (stagedCounts.modified) seg.push(`修改 ${stagedCounts.modified}`);
			if (stagedCounts.renamed) seg.push(`改名 ${stagedCounts.renamed}`);
			if (stagedCounts.deleted) seg.push(`删除 ${stagedCounts.deleted}`);
			const sMeta = sHead.createSpan({
				text: `· ${seg.join(" · ")} · ${stagedNet >= 0 ? "+" : ""}${fmtCount(stagedNet)} 字`,
			});
			vis(sMeta, { fontSize: "10.5px", color: "var(--text-muted)" });
		}
		const sCaret = sHead.createSpan({ text: this.stagedNodeOpen ? "▾" : "▸" });
		vis(sCaret, { fontSize: "10px", color: "var(--text-faint)", flexShrink: "0" });
		sHead.addEventListener("click", () => {
			this.stagedNodeOpen = !this.stagedNodeOpen;
			this.renderDom();
		});
		if (this.stagedNodeOpen && stagedTotal) {
			for (const it of this.items.slice(0, 30)) {
				const row = body.createDiv();
				lay(row, {
					display: "flex", alignItems: "center", gap: "6px", cursor: "pointer",
					padding: "2px 2px 2px 20px", borderRadius: "6px",
				});
				const rs = row.createSpan({ text: statusLabel(it.status) });
				vis(rs, { fontSize: "10px", color: "var(--text-muted)", flexShrink: "0" });
				const rn = row.createSpan({ text: shortName(it.path) });
				lay(rn, { overflow: "hidden", textOverflow: "ellipsis", minWidth: "0" });
				vis(rn, { fontSize: "11px", color: "var(--text-normal)", whiteSpace: "nowrap" });
				row.title = `${it.path}（点击在编辑器中打开）`;
				row.addEventListener("click", () => {
					const af = this.app.vault.getAbstractFileByPath(it.path);
					if (af instanceof TFile) void this.app.workspace.getLeaf(false).openFile(af);
					else new Notice("文件已删除或不存在");
				});
			}
		}

		// 按导出日期分组（at 的 YYYY-MM-DD）
		const groups = new Map<string, ExportRecord[]>();
		for (const rec of history) {
			const d = rec.at ? rec.at.slice(0, 10) : "未知日期";
			const arr = groups.get(d);
			if (arr) arr.push(rec);
			else groups.set(d, [rec]);
		}
		const dates = [...groups.keys()].sort((a, b) =>
			a === "未知日期" ? 1 : b === "未知日期" ? -1 : b.localeCompare(a),
		);
		// 默认仅最近一组展开，其余折叠（"按导出日期折叠显示"）
		if (this.exportGroupsCollapsed.size === 0) {
			for (const d of dates) if (d !== dates[0]) this.exportGroupsCollapsed.add(d);
		}

		const FORMAT_CN: Record<string, string> = {
			zip: "ZIP", markdown: "MD", csv: "CSV", json: "JSON", ics: "ICS", "html-web": "网页",
		};
		for (const d of dates.slice(0, 20)) {
			const recs = groups.get(d)!;
			const gKey = d;
			const gOpen = !this.exportGroupsCollapsed.has(gKey);
			const gHead = body.createDiv();
			lay(gHead, { display: "flex", alignItems: "center", gap: "6px", cursor: "pointer", padding: "3px 2px", borderRadius: "6px" });
			const caret = gHead.createSpan({ text: gOpen ? "▾" : "▸" });
			vis(caret, { fontSize: "10px", color: "var(--text-faint)", flexShrink: "0" });
			const gTitle = gHead.createSpan({ text: `${d} · ${recs.length} 次导出` });
			vis(gTitle, { fontSize: "11.5px", fontWeight: "600", color: "var(--text-normal)" });
			gHead.addEventListener("click", () => {
				if (this.exportGroupsCollapsed.has(gKey)) this.exportGroupsCollapsed.delete(gKey);
				else this.exportGroupsCollapsed.add(gKey);
				this.renderDom();
			});
			if (!gOpen) continue;
			for (const rec of recs) {
				const recKey = exportRecordKey(rec);
				const recOpen = this.expandedExports.has(recKey);
				const row = body.createDiv({ cls: "vc-staging-tl-row" });
				lay(row, { display: "flex", alignItems: "center", gap: "6px", cursor: "pointer", padding: "3px 4px 3px 16px", borderRadius: "6px", flexWrap: "wrap" });
				// BH-27：记录现在可**就地展开**「这次导出了哪些文件」。
				// 数据来自记录里的 files 快照（path + 版本号），不解压 ZIP、也不怕归档被清理。
				const caret = row.createSpan({ text: recOpen ? "▾" : "▸" });
				vis(caret, { fontSize: "10px", color: "var(--text-faint)", flexShrink: "0" });
				// 空心圆点：这次「提交（导出）」已发生
				const dot = row.createSpan({ text: "○" });
				vis(dot, { fontSize: "9px", color: "var(--text-faint)", flexShrink: "0" });
				const fmt = rec.format ?? (rec.archivePath?.toLowerCase().endsWith(".zip") ? "zip" : "markdown");
				const badge = row.createSpan({ text: FORMAT_CN[fmt] ?? fmt });
				vis(badge, {
					fontSize: "10px", padding: "0 5px", borderRadius: "4px", flexShrink: "0",
					color: "var(--text-on-accent)", background: "var(--vc-moss)",
				});
				const range = row.createSpan({ text: `${rec.from} → ${rec.to}` });
				vis(range, { fontSize: "11px", color: "var(--text-normal)", fontVariantNumeric: "tabular-nums" });
				const meta = row.createSpan({
					text: `· ${rec.count} 篇${rec.operator ? " · " + rec.operator : ""}${rec.archivedMissing ? " · 归档已清理" : ""}`,
				});
				vis(meta, { fontSize: "10.5px", color: "var(--text-muted)" });

				// 归档入口单独一颗小按钮：整行点击留给「展开明细」，不再二选一
				if (rec.archivePath) {
					const arch = row.createEl("button", { text: "打开归档", cls: "vc-panel-action" });
					arch.title = `打开 ${rec.archivePath}`;
					arch.addEventListener("click", (e) => {
						e.stopPropagation();
						this.openPath(rec.archivePath!);
					});
				}

				const fileCount = rec.files?.length ?? 0;
				row.title = fileCount
					? `点击${recOpen ? "收起" : "展开"}这次导出的 ${fileCount} 个文件`
					: "这条记录没有文件明细（旧版本导出留下的）";
				row.addEventListener("click", () => {
					if (this.expandedExports.has(recKey)) this.expandedExports.delete(recKey);
					else this.expandedExports.add(recKey);
					this.renderDom();
				});

				if (!recOpen) continue;

				if (!fileCount) {
					const none = body.createDiv({
						text: "这条记录只存了数量，没有文件明细（旧版本导出留下的）。归档若还在，可用「打开归档」查看。",
					});
					vis(none, {
						fontSize: "10.5px", color: "var(--text-faint)",
						padding: "1px 2px 4px 34px", lineHeight: "1.5",
					});
					continue;
				}

				const fl = body.createDiv();
				lay(fl, { display: "flex", flexDirection: "column", gap: "1px", padding: "1px 4px 4px 34px" });
				for (const f of rec.files!.slice(0, EXPORT_FILES_SHOWN)) {
					const fr = fl.createDiv();
					lay(fr, { display: "flex", alignItems: "center", gap: "6px", cursor: "pointer", padding: "1px 2px", borderRadius: "4px" });
					const nm = fr.createSpan({ text: f.path });
					lay(nm, { overflow: "hidden", textOverflow: "ellipsis", minWidth: "0" });
					vis(nm, { fontSize: "11px", color: "var(--text-normal)", whiteSpace: "nowrap" });
					if (f.versionNo != null) {
						const v = fr.createSpan({ text: `v${f.versionNo}` });
						vis(v, { fontSize: "10px", color: "var(--text-faint)", flexShrink: "0" });
					}
					fr.title = `打开 ${f.path}`;
					fr.addEventListener("click", (e) => {
						e.stopPropagation();
						this.openPath(f.path);
					});
				}
				if (rec.files!.length > EXPORT_FILES_SHOWN) {
					const more = fl.createDiv({ text: `还有 ${rec.files!.length - EXPORT_FILES_SHOWN} 个未列出 · 看完整清单请点右上「查看全部 →」` });
					vis(more, { fontSize: "10px", color: "var(--text-faint)", padding: "1px 2px" });
				}
			}
		}
	}

	/**
	 * 「按增量 / 按日期」两档切换。
	 * 视觉上做成**连体分段控件**（segmented）而不是两个独立胶囊：同一维度的互斥两档，
	 * 分成两个孤立的圆角药丸会被读成「两个按钮」，连成一条才表达「二选一」。
	 * 样式全部走 CSS（.vc-stg-seg / .vc-stg-seg-btn），不写内联 !important —— 否则主题与 @media 都改不动。
	 */
	private renderModeSwitch(host: HTMLElement): void {
		const bar = host.createDiv();
		bar.addClass("vc-staging-modeswitch");
		const seg = bar.createDiv({ cls: "vc-stg-seg" });
		seg.setAttribute("role", "tablist");
		const modes: { key: StagingMode; label: string; title: string }[] = [
			{ key: "incremental", label: "按增量", title: "自基线以来的变动（导出暂存队列）" },
			{ key: "date", label: "按日期", title: "按「年 → 月」虚拟文件夹浏览笔记" },
		];
		for (const m of modes) {
			const on = this.mode === m.key;
			const b = seg.createEl("button", { text: m.label, cls: "vc-stg-seg-btn" + (on ? " is-on" : "") });
			b.dataset.mode = m.key;
			b.title = m.title;
			b.setAttribute("role", "tab");
			b.setAttribute("aria-selected", on ? "true" : "false");
			b.addEventListener("click", () => {
				if (this.mode === m.key) return;
				this.mode = m.key;
				if (m.key === "date" && !this.dateLoaded) void this.loadDateTree();
				else this.renderDom();
			});
		}
	}

	/**
	 * 头部卡（2026-11-02 第二批）。
	 *
	 * 改造前：「状态卡」与「概览卡」是**两张卡、两个标题、两个折叠入口**，
	 * 说的却是同一件事 ——「我现在有什么」。视觉上是两段卡片排队，收起要收两次。
	 * 现在合成一张：
	 *   · 卡头 = 标题 + 基线/项数/已勾选摘要 + 刷新 + 导出（主 CTA）+ 收起 + ⋯；
	 *   · 卡体 = 原来的六格统计。
	 * 收起态沿用 `settings.staging.summaryCollapsed`（用户已落盘的值不搬家、不重置）。
	 *
	 * 标题行不再需要以前那套「可换行 + 自身裁剪」的手工布局：`buildHeaderCard` 的
	 * `vc-hcard-sum` 天生 basis:0 先让位，摘要放不下时先省略它、按钮不掉行。
	 */
	private renderHeader(root: HTMLElement): void {
		const baselineTxt = this.state.baselineAt ? `基线 ${stampOf(this.state.baselineAt)}` : "基线 启用时刻";

		const holder = document.createElement("div");
		// 摘要有两种长度（2026-11-02 出图后定）：展开态下面已有六格统计，摘要只留
		// 「N 项 · 勾 X/N」；收起态 body 没了，摘要才换成带基线的完整版（CSS 允许换行）。
		const shortSum = this.headerSummaryText(baselineTxt, true);
		const fullSum = this.headerSummaryText(baselineTxt, false);
		let handle: HeaderCardHandle | null = null;
		const card = buildHeaderCard(holder, {
			cls: "vc-stg-headcard",
			icon: "layers",
			title: this.mode === "date" ? "增量导出 · 按日期" : "增量导出 · 暂存区",
			summary: {
				text: this.summaryCollapsed ? fullSum : shortSum,
				// 完整基线放悬停提示：卡头一行放不下「基线 + 时间」
				title: `${baselineTxt}（上次导出时刻）；项 = 自基线以来变动的笔记数；勾选 = 本次会进导出包的篇数`,
			},
			buttons: [{ icon: "refresh-cw", title: "重新扫描暂存区", onClick: () => this.refresh() }],
			more: this.headMoreItems(),
			// 按日期浏览没有「六格概览」，也就没有可收的卡体 → 不传 buildBody（不出现收起按钮）
			...(this.mode === "incremental"
				? {
						collapsed: this.summaryCollapsed,
						onToggleCollapsed: (c: boolean) => {
							handle?.setSummary(c ? fullSum : shortSum);
							void this.toggleSummary();
						},
						bodyCls: "vc-stg-headbody",
						buildBody: (body: HTMLElement) => this.renderSummaryBody(body),
					}
				: {}),
		});
		handle = card;
		this.headCard = card;
		root.appendChild(card.el);

		// 「导出」是屏幕唯一的主 CTA，必须留在卡头；但组件不回报按钮元素，
		// 而它又要当浮层菜单的锚点（原来的「导出 ▾」二选一行为保持不变）→ 这里自己建一颗塞进 act 区。
		if (this.mode === "incremental") {
			const acts = card.head.querySelector(".vc-hcard-acts") as HTMLElement | null;
			let exBtn: HTMLButtonElement;
			exBtn = buildHeaderButton({
				icon: "download",
				label: "导出",
				title: "导出当前勾选的暂存项",
				primary: true,
				onClick: () => {
					if (exBtn.disabled) return;
					this.openMenu(exBtn, [
						{ label: "导出 ZIP 增量", onPick: () => void this.doExport("zip") },
						{ label: "导出 Markdown（单文件）", onPick: () => void this.doExport("md") },
					]);
				},
			});
			if (acts) acts.insertBefore(exBtn, acts.firstChild);
			else card.head.appendChild(exBtn);
			this.exportBtns = [exBtn];
		} else {
			this.exportBtns = [];
		}
	}

	/**
	 * 批次 5：基线口径放明面。原来完整口径只塞在卡头 title 里，悬停才看得见；
	 * 现在常驻一行，并写明「未勾选项导出后仍保留」这条 git 语义。
	 */
	private renderBaselineNote(root: HTMLElement): void {
		if (this.mode !== "incremental") return;
		const base = this.state.baselineAt ? baselineLabel(this.state.baselineAt) : "启用时刻";
		const note = root.createDiv({ cls: "vc-stg-baseline-note" });
		note.textContent = `基线 ${base} · 只算这之后的变动 · 未勾选的导出后仍留在暂存区`;
		note.title = `扫描起点 ${base}；只有晚于它的变动会进暂存区。导出只推进成功导出文件的版本指纹，基线本身不变。可在 ⋯ 里前移或回到上次导出。`;
	}

	/**
	 * 卡头摘要（勾选变化只改它，不整树重渲）。
	 *
	 * 文案口径（2026-11-02 出图后收紧）：380 宽侧栏里卡头一行要挤下
	 * 「标题 + 摘要 + 导出 + 刷新 + 收起 + ⋯」，摘要只剩约 75px ——
	 * 原来写「基线 2026-10-30 09:34 · 暂无变动」，渲染成「基线 2026-1…」，
	 * 最要紧的项数/勾选数全被截掉。现在只留**月-日 + 项数 + 勾选**，
	 * 基线完整值放 title（悬停看），收起态摘要会换行，此时仍能读全。
	 */
	private headerSummaryText(_baselineTxt: string, short = false): string {
		if (this.mode === "date") {
			const total = this.dateTree.reduce((n, y) => n + y.count, 0);
			return this.dateLoaded ? `按创建时间 · ${total} 篇` : "按创建时间浏览";
		}
		const since = this.state.baselineAt ? stampOf(this.state.baselineAt).slice(5, 10) : "启用";
		const n = this.items.length;
		if (!n) return short ? "暂无变动" : `${since} 起 · 暂无变动`;
		const picked = this.items.filter((i) => this.selected.has(i.path)).length;
		return short ? `${n} 项 · 勾 ${picked}/${n}` : `${since} 起 · ${n} 项 · 勾 ${picked}/${n}`;
	}

	/** 卡头摘要按当前状态重算（勾选变化后调用；长度跟随收起态）。 */
	private refreshHeadSummary(): void {
		const baselineTxt = this.state.baselineAt ? `基线 ${stampOf(this.state.baselineAt)}` : "基线 启用时刻";
		this.headCard?.setSummary(this.headerSummaryText(baselineTxt, !this.summaryCollapsed));
	}

	/** 把原来的「⋯」浮层菜单项转成头卡声明的菜单项（label 原样，含 emoji 前缀）。 */
	private headMoreItems(): MoreMenuItem[] {
		return this.moreMenuItems().map((it) => ({ label: it.label, onClick: it.onPick }));
	}

	/** 「⋯」菜单项：按当前档位组装，低频动作都在里面。 */
	private moreMenuItems(): { label: string; onPick: () => void }[] {
		const items: { label: string; onPick: () => void }[] = [];
		if (this.mode === "incremental") {
			items.push(
				{ label: "↩ 回到上次导出", onPick: () => void this.rewindToLastExport() },
				{ label: "前移 30 天", onPick: () => void this.rewindBaseline(30) },
				{ label: "前移 90 天", onPick: () => void this.rewindBaseline(90) },
				{ label: "全选", onPick: () => void this.toggleAll(true) },
				{ label: "全不选", onPick: () => void this.toggleAll(false) },
				{ label: "重置勾选", onPick: () => void this.doReset() },
				{
					label: "按区间导出（多格式）…",
					onPick: () => {
						if (!this.src) return new Notice("后端未就绪");
						void import("../ui/export-range-modal").then((m) =>
							new m.ExportRangeModal(this.app, this.plugin, this.src!).open(),
						);
					},
				},
				{ label: "在弹窗中打开（双栏）", onPick: () => this.openInModal() },
				{ label: "🗑 清空暂存", onPick: () => void this.doClear() },
			);
		} else {
			items.push(
				{ label: "重要日期…", onPick: () => this.openImportantDates() },
				{
					label: this.dateAllCollapsed() ? "展开全部" : "折叠全部",
					onPick: () => this.toggleDateAll(),
				},
			);
		}
		return items;
	}

	/** 在双栏弹窗中打开暂存区（原顶部的第二个图标按钮）。 */
	private openInModal(): void {
		if (!this.src) {
			new Notice("后端未就绪");
			return;
		}
		void import("../ui/export-staging-modal").then((m) =>
			new m.ExportStagingModal(this.app, this.plugin, this.src!, this.store).open(),
		);
	}

	/** 轻量浮层菜单：锚点按钮下方右对齐，点外部或 Esc 关闭。 */
	private openMenu(anchor: HTMLElement, items: { label: string; onPick: () => void }[]): void {
		this.closeMenu();
		if (!items.length) return;
		const menu = document.createElement("div");
		menu.className = "vc-staging-menu";
		const r = anchor.getBoundingClientRect();
		menu.style.setProperty("position", "fixed");
		menu.style.setProperty("z-index", "1000");
		menu.style.setProperty("top", `${Math.round(r.bottom + 4)}px`);
		menu.style.setProperty("right", `${Math.round(window.innerWidth - r.right)}px`);
		menu.style.setProperty("min-width", "170px");
		menu.style.setProperty("padding", "4px");
		menu.style.setProperty("border-radius", "8px");
		menu.style.setProperty("background", "var(--background-primary)", "important");
		menu.style.setProperty("border", "1px solid var(--background-modifier-border)", "important");
		menu.style.setProperty("box-shadow", "0 6px 18px rgba(0,0,0,0.18)");
		for (const it of items) {
			const b = menu.createEl("button", { text: it.label });
			b.style.setProperty("display", "block");
			b.style.setProperty("width", "100%");
			b.style.setProperty("text-align", "left");
			b.style.setProperty("padding", "6px 8px");
			b.style.setProperty("font-size", "12px");
			b.style.setProperty("border", "none");
			b.style.setProperty("background", "transparent");
			b.style.setProperty("color", "var(--text-normal)", "important");
			b.style.setProperty("cursor", "pointer");
			b.style.setProperty("border-radius", "6px");
			b.addEventListener("click", () => {
				this.closeMenu();
				it.onPick();
			});
		}
		document.body.appendChild(menu);
		this.menuEl = menu;
		const onDoc = (ev: MouseEvent) => {
			if (menu.contains(ev.target as Node)) return;
			this.closeMenu();
		};
		const onEsc = (ev: KeyboardEvent) => {
			if (ev.key === "Escape") this.closeMenu();
		};
		// 延后一帧再挂监听，避免本次点击立刻把菜单关掉
		window.setTimeout(() => {
			document.addEventListener("click", onDoc);
			document.addEventListener("keydown", onEsc);
		}, 0);
		this.menuCleanup = () => {
			document.removeEventListener("click", onDoc);
			document.removeEventListener("keydown", onEsc);
		};
	}

	private closeMenu(): void {
		this.menuCleanup?.();
		this.menuCleanup = null;
		this.menuEl?.remove();
		this.menuEl = null;
	}

	/** 把基线拉回到「最近一次导出」时刻（从导出记录 / 导出日志解析）。 */
	private async rewindToLastExport(): Promise<void> {
		let last: string | null = null;
		try {
			last = await this.plugin.resolveLastExportTime();
		} catch {
			last = null;
		}
		if (!last) {
			new Notice("未找到上次导出记录，无法回退基线（去任意导出入口先导出一次即可）");
			return;
		}
		this.state = await shiftBaselineTo(this.store, this.state, last);
		this.activePath = null;
		await this.render(true);
		new Notice(`基线已回到上次导出 ${fmtBase(last)}`);
	}

	/**
	 * 卡体：原来的「概览」六格（新增 / 修改 / 改名 / 已删除 / 净字数 / 已勾选）。
	 * 折叠已交给头部卡的收起按钮（`settings.staging.summaryCollapsed`），这里不再自建折叠头。
	 */
	private renderSummaryBody(body: HTMLElement): void {
		const counts = { added: 0, modified: 0, renamed: 0, deleted: 0 };
		for (const it of this.items) counts[it.status as ChangeStatus]++;
		const net = this.items.reduce((a, it) => a + (it.netWords || 0), 0);
		const stat = pickedStat(this.items, this.selected, fmtCount);

		const cards = body.createDiv({ cls: "vc-staging-summary" });
		lay(cards, {
			display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(92px, 1fr))",
			gap: "8px",
		});
		// ⚠️ 不再用 `cards.style.display = "none"` 表达收起：折叠由 .vc-hcard.is-collapsed 管。
		// 两处一起控制会出现"点了展开看到空卡体"（DOM 立即展开、内联 display 仍 none）。
		// 2026-12-05（p4 定稿档）：每格补一枚线性图标 —— 参考图是「图标+标签」一行、数字一行，
		// 六格同构后扫读靠图标定位，不再靠数字颜色区分。
		const mk = (num: string, label: string, color: string, icon: string, raw?: string) => {
			const c = cards.createDiv({ cls: "vc-stg-stat" });
			lay(c, { padding: "8px 6px", borderRadius: "8px", textAlign: "center", cursor: "default" });
			const head = c.createDiv({ cls: "vc-stg-stat-head" });
			const ico = head.createSpan({ cls: "vc-stg-stat-ico" });
			setIcon(ico, icon);
			vis(ico, { color });
			const l = head.createSpan({ cls: "vc-stg-stat-label", text: label });
			vis(l, { fontSize: "11px", color: "var(--text-muted)" });
			const n = c.createDiv();
			n.textContent = num;
			// VC-30：缩写后的原值放 title，用户仍能读到精确数字
			if (raw) n.title = raw;
			// 窄屏 92px 卡片放不下 18px 粗体长数字，clamp 自动降档
			vis(n, { fontSize: "clamp(14px, 4vw, 18px)", fontWeight: "700", color, marginTop: "3px" });
		};
		mk(`${counts.added}`, "新增", SEMANTIC_COLOR.added, "plus");
		mk(`${counts.modified}`, "修改", SEMANTIC_COLOR.modified, "pencil");
		mk(`${counts.renamed}`, "改名", "var(--text-normal)", "arrow-right-left");
		mk(`${counts.deleted}`, "已删除", "var(--text-muted)", "trash-2");
		mk(`${net >= 0 ? "+" : ""}${fmtCount(net)}`, "净字数", SEMANTIC_COLOR.net, "file-text", `${net >= 0 ? "+" : ""}${net} 字`);
		// 已勾选卡：保留数字元素引用，勾选变化时由 syncPicked() 实时刷新（避免整树重渲）
		const pc = cards.createDiv({ cls: "vc-stg-stat" });
		lay(pc, { padding: "8px 6px", borderRadius: "8px", textAlign: "center", cursor: "default" });
		const phead = pc.createDiv({ cls: "vc-stg-stat-head" });
		const pico = phead.createSpan({ cls: "vc-stg-stat-ico" });
		setIcon(pico, "check-square");
		vis(pico, { color: "var(--interactive-accent)" });
		const pl = phead.createSpan({ cls: "vc-stg-stat-label", text: "已勾选" });
		vis(pl, { fontSize: "11px", color: "var(--text-muted)" });
		const pn = pc.createDiv();
		pn.textContent = stat.text;
		pn.title = stat.title;
		vis(pn, { fontSize: "clamp(14px, 4vw, 18px)", fontWeight: "700", color: "var(--interactive-accent)", marginTop: "3px" });
		this.pickedNumEl = pn;
	}

	/** 勾选变化后实时刷新「已勾选」计数（概览卡 + 列表卡脚两处）与导出按钮可用态（无需整树重渲）。 */
	private syncPicked(): void {
		const stat = pickedStat(this.items, this.selected, fmtCount);
		if (this.pickedNumEl) {
			this.pickedNumEl.textContent = stat.text;
			this.pickedNumEl.title = stat.title;
		}
		// 列表卡脚仍显示精确值（空间足够），概览卡才缩写
		if (this.footPickedEl) this.footPickedEl.textContent = stat.total ? `${stat.picked}/${stat.total}` : "—";
		// 卡头摘要里的「已勾选 N/M」同源刷新：收起头部时它是唯一还看得见的勾选反馈
		this.refreshHeadSummary();
		// 导出按钮：没有可导出项（新增/修改/改名 且已勾选）时置灰，别让用户点完才被 Notice 教育
		const can = this.items.some((i) => this.selected.has(i.path) && i.status !== "deleted");
		for (const b of this.exportBtns) {
			b.disabled = !can;
			vis(b, { opacity: can ? "1" : "0.5", cursor: can ? "pointer" : "default" });
		}
	}

	/**
	 * 收起 / 展开卡体：只写回设置，**不重渲染**。
	 * 显隐由 `.vc-hcard.is-collapsed` 当场切换（组件的 applyCollapsed 是幂等的）；
	 * 这里再 renderDom 一次会把列表滚动位置打回顶部 —— 收起只为多看点内容，结果跳回开头就白收了。
	 */
	private async toggleSummary(): Promise<void> {
		const s = this.plugin.settings;
		s.staging = { ...(s.staging ?? { summaryCollapsed: false }), summaryCollapsed: !this.summaryCollapsed };
		this.summaryCollapsed = s.staging.summaryCollapsed === true;
		try {
			await this.plugin.saveSettings();
		} catch (e) {
			logError(
				"[VaultChangelog] 保存暂存区概览收起状态失败",
				e instanceof Error ? e.message : String(e),
			);
		}
	}

	/**
	 * 筛选卡下半：搜索 / 类型 chips / 排序 + 批量勾选。
	 * 三条硬规则（本次卡片化的核心，可复制到任何视图）：
	 * ① 一行只放一种身份 —— 输入框独占一行，类型筛选一行，排序与批量操作一行（右侧对齐、上方细分隔线）；
	 * ② 同一维度的 chips 等宽 —— 短文案 + 移动端 flex:1，一排对齐后不会再出现「三长两短」；
	 * ③ 按钮不写解释性括号 —— 「已删除（不进导出包）」改 `title`，标签只留「已删除」。
	 * 样式全部走 CSS class（.vc-stg-search / .vc-stg-chips / .vc-stg-sortrow），不写内联 !important。
	 */
	private renderToolbar(host: HTMLElement): void {
		const tb = host.createDiv({ cls: "vc-staging-toolbar" });

		const search = tb.createEl("input", { type: "text", placeholder: "搜索路径…", cls: "vc-stg-search" });
		search.value = this.query;
		search.addEventListener("input", () => {
			this.query = search.value.trim().toLowerCase();
			this.renderListInner();
		});

		const chips = tb.createDiv({ cls: "vc-stg-chips" });
		const filters: { key: FilterKind; label: string }[] = [
			{ key: "all", label: "全部" },
			...GROUPS.map((g) => ({ key: g.key as FilterKind, label: g.short })),
		];
		for (const f of filters) {
			const active = this.filter === f.key;
			const chip = chips.createEl("button", {
				text: f.label,
				cls: "vc-stg-chip" + (active ? " is-on" : ""),
			});
			chip.dataset.filter = f.key;
			// 「已删除」不进导出包：说明放 title，标签里不写括号（否则一排等宽 chips 会被撑成三长两短）
			if (f.key === "deleted") chip.title = "已删除项仅用于回顾，不会进导出包";
			chip.addEventListener("click", () => {
				this.filter = f.key;
				this.renderListInner();
			});
		}

		// 排序 + 批量勾选：同属「怎么排列 / 怎么批量选」，合成右侧一组，
		// 与上方「筛选看哪些」用一条细分隔线隔开 —— 身份不同就不该挤在同一行。
		const row = tb.createDiv({ cls: "vc-stg-sortrow" });
		const sortLabel = row.createSpan({ text: "排序" });
		vis(sortLabel, { fontSize: "11px", color: "var(--text-faint)" });

		const sortSel = row.createEl("select", { cls: "vc-stg-sort" });
		const addOpt = (v: string, t: string) => sortSel.createEl("option", { value: v, text: t });
		addOpt("time-desc", "最新优先");
		addOpt("path-asc", "路径排序");
		addOpt("net-desc", "净字数优先");
		sortSel.value = this.sort;
		sortSel.addEventListener("change", () => {
			this.sort = sortSel.value as SortKey;
			this.renderListInner();
		});

		const bulk = row.createDiv({ cls: "vc-stg-bulk" });
		const allBtn = bulk.createEl("button", { text: "全选", cls: "vc-stg-mini" });
		const noneBtn = bulk.createEl("button", { text: "全不选", cls: "vc-stg-mini" }); // 「取消」易被误读成「关闭」，改成与「全选」成对的措辞
		allBtn.title = "勾选本档全部可导出项（覆盖此前被排除的项；已删除项不进导出包）";
		noneBtn.title = "清空全部勾选";
		allBtn.addEventListener("click", () => void this.toggleAll(true));
		noneBtn.addEventListener("click", () => void this.toggleAll(false));
	}

	private renderList(root: HTMLElement): void {
		// 列表卡：卡头是「共 N 项」（不随列表滚走），卡体滚动，卡脚是「已勾选 M/N」。
		// 卡头/卡脚固定、只有卡体滚，是卡片式布局相对「一长条 border-bottom」最实际的好处：
		// 几百项滚到一半时，仍然看得见当前筛出了多少、勾了多少。
		const card = root.createDiv({ cls: "vc-panel vc-staging-listcard" });
		lay(card, { flex: "1 1 auto", minHeight: "0" });
		const head = card.createDiv({ cls: "vc-panel-head vc-staging-listhead" });
		const countEl = head.createSpan({ cls: "vc-staging-count" });
		// VC-32：日期分组的整体展开 / 折叠总控（只作用于可见桶，不改「共 N 项」文案）
		// 2026-12-02 任务③：文字版「全部展开/全部折叠」在 360px 卡头里各占 60px，
		// 把「共 N 项」挤成一行放不下 → 改纯图标（26px，手机 34px），title/aria 保留原说明。
		iconBtn(head, ICON_EXPAND_ALL, "全部展开 · 日期分组", "vc-staging-expandall", () => {
			this.bucketCollapsed.clear();
			this.renderListInner();
		});
		iconBtn(head, ICON_COLLAPSE_ALL, "全部收起 · 日期分组", "vc-staging-collapseall", () => {
			for (const bucket of STAGING_DATE_BUCKETS) this.bucketCollapsed.add(bucket.key);
			this.renderListInner();
		});
		this.listHeadEl = head;
		this.listCountEl = countEl;
		const list = card.createDiv({ cls: "vc-staging-list vc-staging-scroll vc-panel-body" });
		// vc-staging-scroll：移动端在此类上覆写为「不内滚、随整列流动」（否则窄屏列表被挤成一条）
		lay(list, { flex: "1", overflowY: "auto", minHeight: "0", padding: "8px 10px" });
		this.listEl = list;
		this.listCardEl = card;
		this.renderListInner();
	}

	// 仅重渲染列表区（搜索/筛选/排序/勾选变化时用，保留滚动位置）
	private renderListInner(): void {
		const list = this.listEl;
		if (!list) return;
		const top = list.scrollTop;
		list.empty();

		const visible = this.visibleItems();
		const picked = this.items.filter((i) => this.selected.has(i.path)).length;

		if (this.items.length === 0) {
			// 空态：做成虚线卡片（原来是裸文字，看不出是「设计好的空态」还是「渲染坏了」）
			// 空态时卡头「共 0 项」没有信息量，隐藏掉，让空态说明成为列表卡唯一的主角。
			if (this.listHeadEl) this.listHeadEl.style.display = "none";
			const empty = list.createDiv();
			lay(empty, {
				padding: "16px 11px", borderRadius: "8px",
				display: "flex", flexDirection: "column", gap: "5px",
			});
			vis(empty, { background: "var(--background-primary)", border: "1px dashed var(--background-modifier-border)" });
			const et = empty.createDiv({ text: "暂存区是空的" });
			vis(et, { fontSize: "13px", fontWeight: "600", color: "var(--text-normal)" });
			const e1 = empty.createDiv({ text: "自上次导出（或清空）以来没有任何变动，暂无增量可导出。" });
			vis(e1, { fontSize: "12px", color: "var(--text-muted)", lineHeight: "1.55" });
			const e2 = empty.createDiv({
				text: "改动任意笔记后本视图会自动重算（也可点右上角刷新），届时这里按「新增 / 修改 / 改名 / 已删除」分组列出。",
			});
			vis(e2, { fontSize: "12px", color: "var(--text-faint)", lineHeight: "1.55" });

			// 「为什么一直是空的」要摆到台面上：基线从不落盘的问题已修，但要让用户知道能拉回更早。
			const e3 = empty.createDiv({
				text: `当前基线 ${fmtBase(this.state.baselineAt)}；想纳入更早的变动，点顶部「回到上次导出 / 前移 N 天」即可拉回基线（早于它的变动按设计不回补）。`,
			});
			vis(e3, { fontSize: "11.5px", color: "var(--text-faint)", lineHeight: "1.55" });
			list.scrollTop = top;
			this.syncPicked();
			return;
		}

		if (this.listHeadEl) this.listHeadEl.style.display = "";
		if (this.listCountEl) {
			this.listCountEl.textContent = `共 ${visible.length} 项`;
			// 勾选数只在有可导出项时才补一句，避免卡头变成「共 0 项 · 已勾选 0 项」的废话
			this.listCountEl.title = picked ? `已勾选 ${picked} 项` : "尚未勾选任何项";
		}

		if (visible.length === 0) {
			const empty = list.createDiv({ cls: "vc-stg-filter-empty" });
			empty.textContent = "没有符合当前筛选 / 搜索的暂存项。";
			// VC-R7：空态给下一步动作，别让用户对着一句「没有」猜怎么恢复。
			const reset = empty.createEl("button", { cls: "vc-stg-filter-reset", text: "清除筛选 / 搜索" });
			reset.addEventListener("click", () => {
				this.query = "";
				this.filter = "all";
				const searchEl = list.ownerDocument.querySelector<HTMLInputElement>(".vc-stg-search");
				if (searchEl) searchEl.value = "";
				for (const chip of Array.from(list.ownerDocument.querySelectorAll<HTMLElement>(".vc-stg-chip"))) {
					chip.toggleClass("is-on", chip.dataset.filter === "all");
				}
				this.renderListInner();
			});
			list.scrollTop = top;
			this.syncPicked();
			return;
		}

		for (const g of GROUPS) {
			const group = visible.filter((i) => i.status === g.key);
			if (!group.length) continue;
			const title = list.createDiv({ cls: "vc-staging-group-title" });
			setIcon(title.createSpan({ cls: `vc-staging-group-ico vc-ico--${g.tone}` }), g.icon);
			title.createSpan({ text: `${g.label}（${group.length}）` });
			vis(title, { fontSize: "12.5px", fontWeight: "600", color: "var(--text-normal)", padding: "6px 0 3px" });
			// 模糊日期分割线：把几百项的平铺切成「今天 / 昨天 / 一周内 / …」几段，好扫读。
			// 每组开头都要一条（含第一条），组内只在跨桶时插入；带桶内计数。
			const byDate = this.sort === "time-desc";
			const counts = new Map<StagingDateBucket, number>();
			if (byDate) {
				for (const it of group) {
					const k = stagingDateBucket(it.timestamp);
					counts.set(k, (counts.get(k) ?? 0) + 1);
				}
			}
			let lastBucket: StagingDateBucket | null = null;
			for (const it of group) {
				if (byDate) {
					const k = stagingDateBucket(it.timestamp);
					if (k !== lastBucket) {
						lastBucket = k;
						const label = STAGING_DATE_BUCKETS.find((b) => b.key === k)?.label ?? k;
						// 可折叠的分组头：与时间树文件夹头同构（caret + 标签 + 计数，点整行折叠/展开）
						const collapsed = this.bucketCollapsed.has(k);
						const hdr = list.createDiv();
						lay(hdr, {
							display: "flex", alignItems: "center", gap: "6px", cursor: "pointer",
							padding: "7px 0 3px", borderTop: "1px solid var(--background-modifier-border)",
						});
						const caret = hdr.createSpan({ text: collapsed ? "▸" : "▾" });
						vis(caret, { fontSize: "10px", color: "var(--text-faint)", flexShrink: "0" });
						const t = hdr.createSpan({ text: `${label}（${counts.get(k) ?? 0}）` });
						vis(t, { fontSize: "11px", color: "var(--text-muted)" });
						hdr.title = collapsed ? `展开「${label}」分组` : `折叠「${label}」分组`;
						hdr.addEventListener("click", () => {
							if (this.bucketCollapsed.has(k)) this.bucketCollapsed.delete(k);
							else this.bucketCollapsed.add(k);
							this.renderListInner();
						});
					}
					// 折叠态：保留分组头（带计数、可再展开），跳过其下的条目
					if (this.bucketCollapsed.has(k)) continue;
				}
				this.renderRow(it, list);
			}
		}
		list.scrollTop = top;
		this.syncPicked();
	}

	private visibleItems(): StagedItem[] {
		let rows = this.items;
		if (this.filter !== "all") rows = rows.filter((i) => i.status === this.filter);
		if (this.query) rows = rows.filter((i) => i.path.toLowerCase().includes(this.query));
		rows = [...rows];
		if (this.sort === "path-asc") rows.sort((a, b) => a.path.localeCompare(b.path));
		else if (this.sort === "net-desc") rows.sort((a, b) => (b.netWords || 0) - (a.netWords || 0));
		else rows.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
		return rows;
	}

	private renderRow(it: StagedItem, parent: HTMLElement): void {
		const wrap = parent.createDiv();
		lay(wrap, { marginBottom: "6px" });

		const active = it.path === this.activePath;
		// 行卡背景走 CSS class（.vc-staging-row），不写内联 !important：
		// 内联 !important 会把 hover 态一起锁死，行就没有点击反馈了。
		const row = wrap.createDiv({ cls: "vc-staging-row" + (active ? " is-active" : "") });
		lay(row, { display: "flex", gap: "7px", alignItems: "flex-start", padding: "6px 7px", borderRadius: "6px", cursor: "pointer" });

		const deletable = it.status === "deleted";
		if (!deletable) {
			const cb = row.createEl("input", { type: "checkbox" });
			cb.checked = this.selected.has(it.path);
			lay(cb, { marginTop: "2px", flexShrink: "0" });
			cb.addEventListener("click", (e) => e.stopPropagation());
			cb.addEventListener("change", () => {
				if (cb.checked) this.selected.add(it.path);
				else this.selected.delete(it.path);
				void this.persistSelection().then(() => this.renderListInner());
			});
		} else {
			const sp = row.createSpan();
			lay(sp, { width: "14px", flexShrink: "0" });
		}

		const main = row.createDiv();
		lay(main, { minWidth: "0", flex: "1" });
		const name = main.createDiv({ text: shortName(it.path) });
		vis(name, { fontSize: "13px", color: "var(--text-normal)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" });
		const meta = main.createDiv();
		vis(meta, { fontSize: "11px", color: "var(--text-faint)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" });
		meta.textContent = `${it.path} · +${it.addedLines}/-${it.removedLines} 行 · ${netText(it)}`;

		const openBtn = row.createEl("button", { text: "↗" });
		vis(openBtn, {
			fontSize: "12px", padding: "0 6px", borderRadius: "6px", cursor: "pointer", flexShrink: "0",
			background: "transparent", border: "1px solid var(--background-modifier-border)", color: "var(--text-muted)",
		});
		openBtn.title = "在编辑器中打开";
		openBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			const af = this.app.vault.getAbstractFileByPath(it.path);
			if (af instanceof TFile) void this.app.workspace.getLeaf(false).openFile(af);
			else new Notice("文件已删除或不存在");
		});

		const preview = wrap.createDiv();
		lay(preview, { display: active ? "block" : "none", marginTop: "4px" });
		if (active && !preview.dataset.loaded) {
			preview.dataset.loaded = "1";
			void this.loadPreview(it, preview);
		}

		row.addEventListener("click", () => {
			this.activePath = this.activePath === it.path ? null : it.path;
			this.renderListInner();
		});
	}

	// ── 预览 ────────────────────────────────────────────────
	private async readContent(ref: string, path: string): Promise<string | null> {
		try {
			const c = await this.src!.getFileContent(ref, path);
			if (c) return c;
		} catch (e) {
		  // 历史 blob 可能已被回收，回退工作区当前内容
		  swallow('views/staging-view:silent', e)
		}
		const af = this.app.vault.getAbstractFileByPath(path);
		if (af instanceof TFile) {
			try {
				return await this.app.vault.read(af);
			} catch {
				return null;
			}
		}
		return null;
	}

	private async loadPreview(it: StagedItem, container: HTMLElement): Promise<void> {
		container.empty();
		const hint = container.createDiv({ text: "正在加载预览…" });
		vis(hint, { color: "var(--text-muted)", fontSize: "12.5px", padding: "4px 2px" });

		if (it.status === "deleted") {
			container.empty();
			const w = container.createDiv();
			vis(w, { fontSize: "13px", color: "var(--text-muted)", padding: "4px 2px" });
			w.textContent = "该文件已删除，没有可导出 / 可预览的本体，仅作为提示列出。";
			return;
		}

		try {
			const src = this.src!;
			const hist = await src.getFileHistory(it.path);
			const versions = hist?.versions ?? [];
			const cur = versions.find((v) => v.ref === it.ref) ?? versions[versions.length - 1];
			const baseTs = it.baselineTimestamp;
			const baseVer = baseTs ? [...versions].filter((v) => v.timestamp <= baseTs).pop() : undefined;

			const curText = (await this.readContent(it.ref, it.path)) ?? "";
			const baseText = baseVer ? await this.readContent(baseVer.ref, it.path) : null;

			container.empty();
			const title = container.createDiv({ text: shortName(it.path) });
			vis(title, { fontSize: "14px", fontWeight: "700", color: "var(--text-normal)", marginBottom: "3px" });

			// 详情头收敛（2026-10-21）：原来 6 个胶囊（状态/版本/当前时间/基线时间/变动/净字数）挤一排，
			// 正是「胶囊平铺」本身。改成一行灰字，用 `·` 分隔 —— 元信息不该比内容更抢眼。
			const parts: string[] = [
				statusLabel(it.status),
				cur?.versionNo != null ? `v${cur.versionNo}` : "",
				stampOf(it.timestamp),
				baseVer
					? `基线 ${stampOf(baseVer.timestamp)}`
					: it.baselineTimestamp
						? `基线 ${stampOf(it.baselineTimestamp)}`
						: "基线：此前未导出",
				`+${it.addedLines} / -${it.removedLines} 行`,
				netText(it),
			];
			// 上次导出（读该篇「导出批次」受管字段末条；未开功能 / 无记录则不显示）
			const bf = this.app.vault.getAbstractFileByPath(it.path);
			if (bf instanceof TFile) {
				const bfm = this.app.metadataCache.getFileCache(bf)?.frontmatter as Record<string, unknown> | undefined;
				const bfield = this.plugin.settings.exportBatchFieldName || "文件导出批次";
				const braw = bfm?.[bfield];
				const blast = Array.isArray(braw) ? braw[braw.length - 1] : typeof braw === "string" ? braw : null;
				if (blast) parts.push(`上次导出 ${String(blast)}`);
			}
			// 详情头 + 模式切换同排：元信息左对齐占满，切换靠右。
			const headRow = container.createDiv({ cls: "vc-preview-head" });
			const metaLine = headRow.createDiv({ cls: "vc-staging-meta-line" });
			metaLine.textContent = parts.filter(Boolean).join(" · ");
			// 「差异 / 全文」是可切换选项（默认差异）：全文不再作为默认展示，但也不剥夺用户查看原文的入口。
			const seg = headRow.createDiv({ cls: "vc-stg-seg vc-stg-seg-sm" });
			const modes: { k: "diff" | "full"; t: string; title: string }[] = [
				{ k: "diff", t: "差异", title: "只看改动（默认）" },
				{ k: "full", t: "全文", title: "查看当前版本全文" },
			];
			for (const m of modes) {
				const b = seg.createEl("button", {
					text: m.t,
					cls: "vc-stg-seg-btn" + (this.previewMode === m.k ? " is-on" : ""),
				});
				b.title = m.title;
				b.addEventListener("click", () => {
					if (this.previewMode === m.k) return;
					this.previewMode = m.k;
					void this.loadPreview(it, container);
				});
			}

			const box = container.createDiv({ cls: "vc-preview-diff" });
			if (this.previewMode === "full") {
				// 全文分支：只作为主动切换的备选
				renderPlainText(
					box,
					curText,
					baseText === null || baseText === ""
						? "该文件此前未导出过；以下为当前版本全文。"
						: "以下为当前版本全文（非差异）。",
				);
			} else if (baseText === null || baseText === "") {
				renderDiffLite(box, "", curText, {
					limit: PREVIEW_DIFF_LIMIT,
					note: baseVer
						? "基线版本内容已不可用（历史快照被回收），以下按「全部新增」显示差异。"
						: "该文件此前未导出过，无基线版本；以下是把现有内容整体视为新增的差异。",
				});
			} else {
				renderDiffLite(box, baseText, curText, { limit: PREVIEW_DIFF_LIMIT });
			}
		} catch (e) {
			container.empty();
			const err = container.createDiv({ text: "预览加载失败：" + (e instanceof Error ? e.message : String(e)) });
			vis(err, { color: "var(--text-muted)", fontSize: "12.5px" });
		}
	}

	// ── 底部操作 ─────────────────────────────────────────────
	private renderFoot(root: HTMLElement): void {
		// 按钮收敛（2026-09-29）：导出上移到顶部「导出 ▾」，重置勾选 / 清空暂存 / 基线回溯
		// 收进「⋯」菜单。这里只留一行「已勾选 N / 总数」状态，不再平铺四个按钮。
		// 卡片化后它挂在**列表卡的卡脚**（`this.listCardEl`）而不是页面底部：
		// 卡头报「共 N 项」、卡脚报「已勾选 M/N」，一上一下夹住滚动区，数字才对得上号。
		const host = this.listCardEl ?? root;
		const foot = host.createDiv({ cls: "vc-staging-foot" });
		lay(foot, { display: "flex", alignItems: "center", gap: "6px", padding: "6px 10px" });
		vis(foot, { borderTop: "1px solid var(--background-modifier-border)" });
		const label = foot.createSpan({ text: "已勾选" });
		vis(label, { fontSize: "11.5px", color: "var(--text-faint)" });
		// 注意：**不要**复用 this.pickedNumEl —— 那是概览卡里的数字。
		// 此前 renderFoot 把 pickedNumEl 抢过去，导致概览卡的「已勾选」永远停在初始值。
		this.footPickedEl = foot.createSpan();
		vis(this.footPickedEl, { fontSize: "11.5px", color: "var(--text-muted)" });
		this.syncPicked();
	}

	// ── 「按日期」档：时间树 ────────────────────────────────

	/**
	 * 收集「文件 → 创建时间」。
	 * 兜底链（先可靠后凑合）：快照的**首见时间**（会跟踪重命名） → `stat.ctime`（跨设备不可靠，仅兜底）。
	 * 拿不到的一律进「未知时间」，**不猜**；ctime 兜底保证**首次打开就有内容** ——
	 * 这正是增量导出「基线死锁导致恒空」的教训。
	 */
	private async collectTimeEntries(): Promise<TimeEntry[]> {
		const out: TimeEntry[] = [];
		const seen = new Set<string>();
		let fromIndex = 0;

		try {
			const all = (await this.src?.getAllEntries?.()) ?? [];
			for (const e of all) {
				// 已删除的不算当前库里的笔记；旧路径（`renamedTo`）历史留在新路径下，避免重复计数
				if (e.deleted || e.renamedTo) continue;
				if (seen.has(e.path)) continue;
				seen.add(e.path);
				out.push({ path: e.path, createdAt: e.createdAt });
				fromIndex++;
			}
		} catch (e) {
		  /* 后端不支持（如 Git 后端）→ 走 ctime 兜底 */
		  swallow('views/staging-view:silent', e)
		}

		let fallback = 0;
		for (const f of this.app.vault.getMarkdownFiles()) {
			if (seen.has(f.path)) continue;
			seen.add(f.path);
			out.push({ path: f.path, createdAt: f.stat.ctime });
			fallback++;
		}

		if (!out.length) this.dateSourceNote = "口径：没有可浏览的笔记";
		else if (!fromIndex) this.dateSourceNote = "口径：文件系统创建时间（ctime，跨设备可能不准）";
		else if (fallback) this.dateSourceNote = "口径：快照「首次记录」时间为主，ctime 兜底";
		else this.dateSourceNote = "口径：快照「首次记录」时间";
		return out;
	}

	private async loadDateTree(): Promise<void> {
		if (this.dateLoading) return;
		this.dateLoading = true;
		this.renderDom();
		try {
			const entries = await this.collectTimeEntries();
			const firstLoad = !this.dateLoaded;
			const tree = buildYearMonthTree(entries, { unknownLabel: UNKNOWN_LABEL });
			this.dateTree = tree;
			// 记录 path→创建时间(ms)，供「重要日期」命中与活跃度计算复用
			this.dateEntries = new Map();
			for (const e of entries) {
				const ms = toMs(e.createdAt);
				if (ms != null) this.dateEntries.set(e.path, ms);
			}
			// 预计算每篇字数（供文件夹/文件两行字数汇总；只读不改）
			this.dateWords = new Map();
			for (const f of this.app.vault.getMarkdownFiles()) {
				this.dateWords.set(f.path, getNoteWordCount(this.app, f));
			}
			// 默认展开最近一年（其余折叠），别一上来就一片空白，也别把全部摊开撑爆侧栏
			if (firstLoad) this.dateCollapsed = new Set(tree.slice(1).map((n) => `y:${n.year}`));
			this.dateLoaded = true;
		} catch (e) {
			logError("[VaultChangelog] 时间树统计失败", e instanceof Error ? e.message : String(e));
			this.dateTree = [];
			this.dateSourceNote = "统计失败，点刷新重试";
		} finally {
			this.dateLoading = false;
			this.renderDom();
		}
	}

	private renderDateTree(root: HTMLElement): void {
		const wrap = root.createDiv();
		wrap.addClass("vc-staging-scroll");
		lay(wrap, { flex: "1 1 auto", minHeight: "0", overflowY: "auto", padding: "10px 10px 16px" });

		if (this.dateLoading) {
			const t = wrap.createDiv({ text: "正在统计笔记时间…" });
			vis(t, { fontSize: "12.5px", color: "var(--text-muted)", padding: "8px 2px" });
			return;
		}
		if (!this.dateTree.length) {
			const t = wrap.createDiv({ text: this.dateSourceNote || "没有可浏览的笔记。" });
			vis(t, { fontSize: "12.5px", color: "var(--text-muted)", padding: "8px 2px", lineHeight: "1.6" });
			return;
		}

		// 重要日期命中：遍历（path→创建时间），把命中文件的颜色/标签按列表下标分配，供树渲染复用
		const dates = this.plugin.settings.staging?.importantDates ?? [];
		this.dateColorByPath.clear();
		this.dateLabelByPath.clear();
		if (dates.length && this.dateEntries.size) {
			dates.forEach((d, i) => {
				const color = colorForIndex(i);
				for (const [path, createdAt] of this.dateEntries) {
					if (matchImportant(createdAt, [d])) {
						this.dateColorByPath.set(path, color);
						this.dateLabelByPath.set(path, d.label || d.start);
					}
				}
			});
		}
		const firstHitColor = (paths: string[]): string | null => {
			for (const p of paths) {
				const c = this.dateColorByPath.get(p);
				if (c) return c;
			}
			return null;
		};

		// 顶部工具栏：全局「折叠全部 / 展开全部」合一按钮 + 重要日期管理
		const bar = wrap.createDiv();
		bar.addClass("vc-date-toolbar");
		lay(bar, { display: "flex", flexWrap: "wrap", gap: "6px", padding: "0 0 8px" });
		// 2026-12-05：文字二态钮 → 两颗固定语义图标钮（当前没意义的那颗置灰）
		const bExpand = iconBtn(bar, ICON_EXPAND_ALL, "全部展开 · 日期分组", "vc-date-fold-btn", () =>
			this.setDateAllCollapsed(false),
		);
		bExpand.disabled = !this.dateAllCollapsed();
		const bCollapse = iconBtn(bar, ICON_COLLAPSE_ALL, "全部折叠 · 日期分组", "vc-date-fold-btn", () =>
			this.setDateAllCollapsed(true),
		);
		bCollapse.disabled = this.dateAllCollapsed();
		const mgmt = bar.createEl("button", { text: "重要日期" });
		vis(mgmt, {
			fontSize: "12px", padding: "2px 10px", borderRadius: "999px", cursor: "pointer",
			border: "1px solid var(--background-modifier-border)", background: "transparent", color: "var(--text-normal)",
		});
		mgmt.addEventListener("click", () => this.openImportantDates());

		const note = wrap.createDiv();
		note.textContent = this.dateSourceNote;
		vis(note, { fontSize: "11px", color: "var(--text-faint)", paddingBottom: "6px", lineHeight: "1.5" });

		for (const year of this.dateTree) {
			const yKey = `y:${year.year}`;
			const yOpen = !this.dateCollapsed.has(yKey);
			const yRow = wrap.createDiv();
			yRow.dataset.nodeKey = yKey;
			// 文件夹（年）要明显强于文件：更大更粗的字 + 苔绿底 + 左强调边 + 上下留白分组
			lay(yRow, {
				display: "flex", alignItems: "center", gap: "7px", cursor: "pointer",
				padding: "7px 9px", borderRadius: "9px", margin: "8px 0 3px",
			});
			// 261201：日期树去彩色边条与 emoji，统一线性图标 + 文字层级
			this.dateCaret(yRow, yOpen);
			const yIcon = yRow.createSpan();
			setIcon(yIcon, "folder-open");
			vis(yIcon, { color: "var(--text-muted)", flexShrink: "0", lineHeight: "1" });
			const yt = yRow.createSpan({ text: year.year === UNKNOWN_LABEL ? UNKNOWN_LABEL : `${year.year} 年` });
			vis(yt, { fontSize: "14px", fontWeight: "700", color: "var(--text-normal)" });
			this.dateCount(yRow, year.count, this.folderWordsYear(year));
			this.bindDateToggle(yRow, yKey);
			if (!yOpen) continue;

			for (const month of year.months) {
				// 未知时间不分月：直接摊平文件
				if (year.year === UNKNOWN_LABEL) {
					for (const p of month.paths) this.renderDateFile(wrap, p, 22);
					continue;
				}
				const mKey = `m:${month.key}`;
				const mOpen = !this.dateCollapsed.has(mKey);
				const mRow = wrap.createDiv();
				mRow.dataset.nodeKey = mKey;
				// 文件夹（月）弱一档，但仍是「文件夹」：缩进 + 淡苔绿底 + 绿色左导轨
				lay(mRow, {
					display: "flex", alignItems: "center", gap: "6px", cursor: "pointer",
					padding: "5px 9px", borderRadius: "8px", margin: "2px 0 2px 14px",
				});
				this.dateCaret(mRow, mOpen);
				const mIcon = mRow.createSpan();
				setIcon(mIcon, "folder-closed");
				vis(mIcon, { color: "var(--text-faint)", flexShrink: "0", lineHeight: "1" });
				const mt = mRow.createSpan({ text: `${Number(month.month)} 月 · ${month.key}` });
				vis(mt, { fontSize: "13px", fontWeight: "600", color: "var(--text-normal)" });
				this.dateCount(mRow, month.paths.length, this.folderWordsMonth(month));
				this.bindDateToggle(mRow, mKey);
				if (!mOpen) continue;
				// 月下按「日」分组：同日多篇自然成簇，比任何分隔线都管用
				const days = month.days ?? [];
				if (!days.length) {
					for (const p of month.paths) this.renderDateFile(wrap, p, 24);
				} else {
					for (const d of days) this.renderDateDay(wrap, d);
				}
			}
		}
	}

	/** 在行首插入一条彩色竖条（命中重要日期的标记；颜色内联，避开品牌色与收藏色）。 */
	/** 某条重要日期对应批次文件的活跃度（总/活）；活跃 = mtime 在近 ACTIVE_WINDOW_DAYS 天内有修改。 */
	private activityForDate(d: ImportantDate): { total: number; active: number } {
		const { startMs, endMs } = rangeOf(d);
		let total = 0;
		let active = 0;
		const now = Date.now();
		const win = ACTIVE_WINDOW_DAYS * 86400000;
		for (const [path, createdAt] of this.dateEntries) {
			if (createdAt >= startMs && createdAt <= endMs) {
				total++;
				const f = this.app.vault.getAbstractFileByPath(path);
				if (f instanceof TFile && now - f.stat.mtime <= win) active++;
			}
		}
		return { total, active };
	}

	private dateCaret(row: HTMLElement, open: boolean): void {
		const c = row.createSpan({ text: open ? "▾" : "▸" });
		vis(c, { fontSize: "10px", color: "var(--text-faint)", flexShrink: "0", lineHeight: "1" });
	}

	private dateCount(row: HTMLElement, n: number, words?: number): void {
		const c = row.createSpan();
		lay(c, { marginLeft: "auto", display: "flex", gap: "6px", alignItems: "baseline" });
		vis(c, { fontSize: "11px", color: "var(--text-muted)", flexShrink: "0", fontVariantNumeric: "tabular-nums" });
		c.createSpan({ text: `${n} 篇` });
		if (words != null) {
			const w = c.createSpan({ text: `${fmtCount(words)} 字` });
			vis(w, { color: "var(--text-faint)" });
		}
	}

	private bindDateToggle(row: HTMLElement, key: string): void {
		row.addEventListener("click", () => {
			if (this.dateCollapsed.has(key)) this.dateCollapsed.delete(key);
			else this.dateCollapsed.add(key);
			this.renderDom();
		});
	}

	/** 单篇「热/冷」分级：近 30 天改过=热，31~90 天=温，超过 90 天未改=冷。 */
	private heatTierOf(path: string): "hot" | "warm" | "cold" {
		const f = this.app.vault.getAbstractFileByPath(path);
		if (!(f instanceof TFile)) return "warm";
		const days = (Date.now() - f.stat.mtime) / 86400000;
		if (days <= 30) return "hot";
		if (days <= ACTIVE_WINDOW_DAYS) return "warm";
		return "cold";
	}
	private folderWordsYear(y: YearNode): number {
		let s = 0;
		for (const m of y.months) for (const p of m.paths) s += this.dateWords.get(p) ?? 0;
		return s;
	}
	private folderWordsMonth(m: MonthNode): number {
		let s = 0;
		for (const p of m.paths) s += this.dateWords.get(p) ?? 0;
		return s;
	}

	private renderDateFile(parent: HTMLElement, path: string, indentPx: number): void {
		const go = () => {
			this.activePath = path;
			this.renderDom();
			this.openPath(path);
		};
		const tier = this.heatTierOf(path);
		const row = parent.createDiv();
		row.title = path;
		row.dataset.filePath = path;
		row.addClass("vc-date-file");
		// 冷热档位（供 CSS 画可扫读色带）；当前打开条目高亮（与增量档 active 一致）
		row.dataset.heat = tier;
		if (path === this.activePath) row.addClass("is-active");
		// 261201：重要日期保留文字提示，去掉彩色竖条；冷热档也不再用颜色
		const label = this.dateLabelByPath.get(path);
		if (label) row.title = `${path} · 重要日期：${label}`;
		lay(row, {
			display: "flex", flexDirection: "column", gap: "3px", cursor: "pointer",
			padding: `7px 8px 7px ${indentPx}px`, margin: `0 0 5px 14px`,
			borderLeft: "1px solid var(--background-modifier-border)",
		});
		// 第一行：线性文件图标 + 文件名 + 打开按钮
		const line1 = row.createDiv();
		lay(line1, { display: "flex", alignItems: "center", gap: "6px" });
		const fileIco = line1.createSpan();
		setIcon(fileIco, "file-text");
		vis(fileIco, { color: "var(--text-faint)", flexShrink: "0", lineHeight: "1" });
		const name = line1.createSpan({ text: shortName(path) });
		lay(name, { flex: "1 1 auto", minWidth: "0" });
		vis(name, {
			fontSize: "12.5px", color: "var(--text-normal)",
			overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
		});
		const open = line1.createEl("button");
		setIcon(open, "external-link");
		lay(open, { marginLeft: "auto", flexShrink: "0" });
		vis(open, {
			fontSize: "11px", padding: "0 5px", borderRadius: "6px", cursor: "pointer",
			background: "transparent", border: "1px solid var(--background-modifier-border)", color: "var(--text-muted)",
		});
		open.title = "在编辑器中打开";
		// 第二行：字数（k/w 缩写，与全站口径一致）
		const words = this.dateWords.get(path) ?? 0;
		const line2 = row.createDiv();
		setIcon(line2.createSpan(), "pen-line");
		line2.createSpan({ text: `${fmtCount(words)} 字` });
		vis(line2, { display: "flex", alignItems: "center", gap: "4px", fontSize: "11px", color: "var(--text-faint)", paddingLeft: "12px" });
		row.addEventListener("click", go);
		open.addEventListener("click", (e) => {
			e.stopPropagation();
			go();
		});
	}

	/** 月下的「日」节点：比月更弱一档（更浅的底 + 更细的导轨 + 更深的缩进），可折叠。 */
	private renderDateDay(parent: HTMLElement, day: DayNode): void {
		const dKey = `d:${day.key}`;
		const dOpen = !this.dateCollapsed.has(dKey);
		const dRow = parent.createDiv();
		dRow.dataset.nodeKey = dKey;
		lay(dRow, {
			display: "flex", alignItems: "center", gap: "6px", cursor: "pointer",
			padding: "4px 9px", borderRadius: "7px", margin: "6px 0 2px 28px",
		});
		this.dateCaret(dRow, dOpen);
		const dIcon = dRow.createSpan();
		setIcon(dIcon, "calendar-days");
		vis(dIcon, { color: "var(--text-faint)", flexShrink: "0", lineHeight: "1" });
		const dt = dRow.createSpan({ text: `${Number(day.day)} 日` });
		vis(dt, { fontSize: "12px", fontWeight: "600", color: "var(--text-normal)" });
		this.dateCount(dRow, day.paths.length, this.folderWordsDay(day));
		this.bindDateToggle(dRow, dKey);
		if (!dOpen) return;
		for (const p of day.paths) this.renderDateFile(parent, p, 46);
	}

	private folderWordsDay(d: DayNode): number {
		let s = 0;
		for (const p of d.paths) s += this.dateWords.get(p) ?? 0;
		return s;
	}

	private openPath(path: string): void {
		const af = this.app.vault.getAbstractFileByPath(path);
		if (af instanceof TFile) void this.app.workspace.getLeaf(false).openFile(af);
		else new Notice("文件已删除或不存在");
	}

	// ── 动作 ────────────────────────────────────────────────
	private async persistSelection(): Promise<void> {
		const excluded = computeExcluded(this.items, this.selected);
		this.state = await saveExcluded(this.store, this.state, excluded);
	}

	private async toggleAll(on: boolean): Promise<void> {
		// VC-31（2026-11-12）：state.excluded 正是「上次未勾选」的落盘结果，
		// 拿它反过来过滤本次「全选」会自锁（用户点过一次全不选后永远勾不回来）。
		// 全选是显式意图，直接覆盖；persistSelection 随后把 excluded 清成只剩不可导出项。
		if (on) {
			this.selected = resolveSelectAll(exportableItems(this.items));
		} else {
			this.selected = new Set();
		}
		await this.persistSelection();
		this.renderListInner();
	}

	private async doReset(): Promise<void> {
		this.state = await resetExcluded(this.store, this.state);
		this.selected = new Set(exportableItems(this.items).map((i) => i.path));
		new Notice("已恢复全部勾选");
		this.renderListInner();
	}

	private async doClear(): Promise<void> {
		const ok = await confirmAction(
			this.app,
			"将重置基线并清空全部暂存项与勾选。此操作会把所有已跟踪变动视为「已处理」，下次再改动才重新计入。确定继续？",
			{ title: "清空暂存区", confirmText: "清空" },
		);
		if (!ok) return;
		this.state = await clearStaging(this.store, this.state, this.items);
		this.activePath = null;
		await this.render(true);
		new Notice("暂存区已清空");
	}

	/** 把整体基线往前挪 N 天：只改 baselineAt，保留逐文件指纹（已导出过的不会回灌旧版本）。 */
	private async rewindBaseline(days: number): Promise<void> {
		this.state = await shiftBaselineTo(this.store, this.state, isoDaysAgo(days));
		this.activePath = null;
		await this.render(true);
		new Notice(`基线已前移到 ${days} 天前，正在重算暂存项`);
	}

	/** 时间树是否处于「全部折叠」。 */
	private dateAllCollapsed(): boolean {
		const totalNodes = this.dateTree.reduce(
			(n, y) => n + 1 + y.months.reduce((m, mo) => m + 1 + (mo.days?.length ?? 0), 0),
			0,
		);
		return totalNodes > 0 && this.dateCollapsed.size >= totalNodes;
	}

	/** 折叠全部 / 展开全部（「按日期」档时间树，含日层级）。 */
	private toggleDateAll(): void {
		this.setDateAllCollapsed(!this.dateAllCollapsed());
	}

	/** 显式设定全展开/全折叠（2026-12-05：给两颗固定语义图标钮用，不再靠 toggle 猜状态）。 */
	private setDateAllCollapsed(collapsed: boolean): void {
		if (!collapsed) {
			this.dateCollapsed.clear();
		} else {
			const all = new Set<string>();
			for (const y of this.dateTree) {
				all.add(`y:${y.year}`);
				for (const m of y.months) {
					all.add(`m:${m.key}`);
					for (const d of m.days ?? []) all.add(`d:${d.key}`);
				}
			}
			this.dateCollapsed = all;
		}
		this.renderDom();
	}

	/** 打开重要日期管理（「按日期」档）。 */
	private openImportantDates(): void {
		new ImportantDatesModal(
			this.app,
			this.plugin,
			(d) => this.activityForDate(d),
			() => this.renderDom(),
		).open();
	}

	private async doExport(kind: "zip" | "md"): Promise<void> {
		const src = this.src;
		if (!src) {
			new Notice("后端未就绪");
			return;
		}
		const picked = this.items.filter((i) => this.selected.has(i.path) && i.status !== "deleted");
		if (!picked.length) {
			new Notice("请先勾选要导出的文件（已删除项不会进包）");
			return;
		}
		const s = this.plugin.settings;
		const ok = await confirmExport(this.app, buildStagedExportPreview({
			format: kind === "zip" ? "zip" : "markdown",
			count: picked.length,
			rest: this.items.length - picked.length,
			baselineText: this.state.baselineAt ? baselineLabel(this.state.baselineAt) : "启用时刻",
			exportDir: s.exportDir,
			batchFieldEnabled: s.exportBatchFieldEnabled === true,
			fileList: picked.map((i) => ({ path: i.path, status: i.status, timestamp: i.timestamp })),
		}));
		if (!ok) return;
		const onExported = (rec: ExportRecord) => void this.plugin.recordExport({ ...rec, operator: "暂存区视图" });
		try {
			let donePaths: string[] = [];
			if (kind === "zip") {
				const r = await exportStagedZip(this.app, src, picked, {
					exportDir: s.exportDir,
					maxExportZips: s.maxExportZips,
					logExportToLog: s.logExportToLog,
					logDeletedFiles: s.logDeletedFiles,
					flatten: false,
					onExported,
				});
				donePaths = r.files.map((f) => f.path);
			} else {
				const r = await exportStagedMarkdown(this.app, src, picked, {
					exportDir: s.exportDir,
					logExportToLog: s.logExportToLog,
					logDeletedFiles: s.logDeletedFiles,
					baselineAt: this.state.baselineAt,
					onExported,
				});
				donePaths = r.files;
			}
			if (!donePaths.length) return;
			const done = this.items.filter((i) => donePaths.includes(i.path));
			this.state = await advanceBaseline(this.store, this.state, done);
			new Notice(exportReceiptText(donePaths.length, this.items.length - donePaths.length));
			await this.render(true);
		} catch (e) {
			new Notice("导出失败：" + (e instanceof Error ? e.message : String(e)));
		}
	}
}

// ── 模块级助手 ──

/** 基线时间显示：ISO → **本地**可读。别直接用 toISOString()，UTC 会把东八区的日期推前一天。 */
function fmtBase(iso: string): string {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return iso;
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// iconBtn 已删除（2026-11-02）：头部卡片化后「刷新」走 buildHeaderButton，
// 那一套透明底 + 手写内边距的图标按钮不再是任何头部的一部分。
