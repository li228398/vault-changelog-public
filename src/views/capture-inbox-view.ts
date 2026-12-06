/**
 * 捕获箱（收件箱）· 待分流视图（TAB 主视图）。
 *
 * 形态（2026-09-28 重构，用户拍板）：
 *  - **TAB 视图**：不再停靠右侧栏，从主标签页 / 命令 / ribbon 打开。
 *  - **自动分流**：仅手动按钮触发，且**每次都先进预览态**——逐条列出「文件 → 目标（规则）」，
 *    确认后才执行。预览做成**视图内的一屏**而非模态，因为允许点条目跳原文核对，
 *    而模态一打开文件就被关掉（见 feedback_view_over_modal）。
 *  - **批量勾选**：复选框 + 全选，可「归档选中 / 忽略选中」（归档同样先走预览态）。
 *
 * 复用而非重写：建议由 `capture-triage.suggestForFiles` 算，执行走 `archiveFiles`
 * （organize 标准管道：绝不覆盖 + 整批可撤销 + 写审计日志）。
 */

import { ItemView, WorkspaceLeaf, Notice, TFile, debounce, setIcon } from "obsidian";
import type VaultChangelog from "../main";
import { isHeadCollapsed, setHeadCollapsed } from "../ui/head-collapse";
import {
	collectCaptureItems,
	createInCaptureBox,
	ensureCaptureSettings,
	normCaptureRoot,
	moveBackToInbox,
	moveIntoWaystation,
	waystationFolder,
	MoveToFolderModal,
	type CaptureItem,
} from "../capture-inbox";
import {
	archiveFiles,
	captureRules,
	collectExistingIndex,
	misconfiguredBoxRules,
	moveToFolder,
	suggestForFiles,
	type CaptureSuggestion,
	type ExistingIndex,
} from "../capture-triage";
import type { ClassifyRule } from "../core/auto-classify";
import { buildEmptyState } from "../ui/empty-state";
import { confirmAction } from "../ui/confirm";
import { RefactorOutlinePanel } from "../ui/refactor-outline-panel";

/**
 * 批量清理的单批上限（v2026.11.03，P2）。
 * 沿用插件内「自动整理 maxMoves」的默认口径（200）—— 一把删几百篇时手滑代价太大。
 */
const CLEANUP_BATCH_LIMIT = 200;
import { buildMoreButton, type MoreMenuItem } from "../ui/more-menu";
import { CaptureRulesModal } from "../ui/capture-rules-modal";
import { getNoteWordCount, getNoteTags } from "../reading-status";
import {
	toCleanupCandidate,
	isCleanupExcluded,
	filterDupClusters,
	type CleanupExcludeCfg,
} from "../core/cleanup-scan";
import { detectDuplicates, mergeClusterContent, type DuplicateCluster } from "../duplicate-detect";
import { DEFAULT_SETTINGS } from "../settings";
import { swallow } from '../core/swallow'

export const CAPTURE_INBOX_VIEW_TYPE = "vault-changelog-capture-inbox";

/** Notice 时长分级：普通 3s / 重要 8s（成功也要反馈，失败给更长时长）。 */
const NOTICE_NORMAL = 3000;
const NOTICE_IMPORTANT = 8000;

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}
function whenText(ms: number): string {
	const d = new Date(ms);
	return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function sizeText(bytes: number): string {
	if (!bytes) return "空";
	return bytes < 1024 ? `${bytes} B` : `${Math.round(bytes / 1024)} KB`;
}
/** `归档/周报/260926.md` → `归档/周报`（展示真实的最终落点） */
function targetText(to: string): string {
	const i = to.lastIndexOf("/");
	return i > 0 ? to.slice(0, i) : to;
}

/** `2026-10` —— 未处理段按日期分组时的组名（年月）。 */
function monthKey(ms: number): string {
	const d = new Date(ms || Date.now());
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

/** 未处理段分组：按收件箱一级子文件夹，或按年月（均新→旧）。 */
function groupPending(
	items: CaptureItem[],
	mode: "folder" | "date",
): Array<[string, CaptureItem[]]> {
	const map = new Map<string, CaptureItem[]>();
	for (const it of items) {
		const key = mode === "folder" ? it.folder || "（收件箱根目录）" : monthKey(it.mtime);
		const arr = map.get(key);
		if (arr) arr.push(it);
		else map.set(key, [it]);
	}
	const keys = [...map.keys()].sort((a, b) => b.localeCompare(a, "zh-Hans-CN"));
	return keys.map((k) => [k, map.get(k)!]);
}

type ViewMode = "list" | "preview";

interface PlanRow {
	file: TFile;
	to: string;
	ruleName: string;
}

/** 「待清理」分区里的一条候选（空文件 / 待废弃，可同时成立）。 */
interface CleanupItem {
	file: TFile;
	/** 0 字节或无正文。 */
	empty: boolean;
	/** frontmatter 标了 待废弃 / 废弃 / 待删除 等。 */
	deprecated: boolean;
	words: number;
	size: number;
}

export class CaptureInboxView extends ItemView {
	plugin: VaultChangelog;
	private closed = false;
	/** 是否同时展示被「忽略」的项 */
	private showDismissed = false;
	/** 未处理段分组方式：收件箱文件夹（默认）/ 日期（年月）。2026-10-12 用户要求可切换。 */
	private groupBy: "folder" | "date" = "folder";
	/** 已处理段（中转站）是否展开 */
	private processedOpen = true;
	/** 「重构」直达：主区换成大纲面板（2026-10-12 用户要求收件箱内直接重构）。 */
	private refactorFile: TFile | null = null;
	private refactorPanel: RefactorOutlinePanel | null = null;
	/** 面板宿主：跨重渲染复用同一元素，保住勾选/折叠/范围模式。 */
	private refactorHost: HTMLElement | null = null;
	/** 重构完成后自动进入分流预览（渲染完消费一次）。 */
	private autoTriage = false;
	/** 箱内增/删/改名 → 重算，并让路径索引缓存失效 */
	private refreshDebounced = debounce(() => {
		this.idx = null;
		this.cleanupItems = null;
		this.dupItems = null;
		this.dupScanning = false;
		this.cleanupSelected.clear();
		this.render();
	}, 800);
	/** 搜索输入防抖 160ms，避免每次按键全量重扫 */
	private searchDebounced = debounce(() => this.render(), 160);

	private query = "";
	private selected = new Set<string>();
	private mode: ViewMode = "list";
	private plan: PlanRow[] = [];
	/** 全库路径索引缓存：只在 vault 事件时失效，避免每次 render 都全库扫描 */
	private idx: ExistingIndex | null = null;
	/** 当前渲染出的可见项与其建议，供「自动分流 / 全选」复用，避免重复计算 */
	private currentVisible: CaptureItem[] = [];
	private currentSuggests: Map<string, CaptureSuggestion> = new Map();

	private searchInput: HTMLInputElement | null = null;
	private refocusSearch = false;

	/** 待清理分区是否展开（默认折叠，避免每次渲染都扫全库）。 */
	private cleanupOpen = false;
	/** 待清理候选缓存：展开时算一次，vault 变动或删除/忽略后清空重算。 */
	private cleanupItems: CleanupItem[] | null = null;
	/** 待清理里的「重复文件」候选（异步扫描，展开才算）。 */
	private dupItems: DuplicateCluster[] | null = null;
	/** 重复文件扫描进行中（防重复触发）。 */
	private dupScanning = false;
	/** 待清理批量勾选：被选中的文件路径（与待分流的 this.selected 互不干扰）。 */
	private cleanupSelected = new Set<string>();

	constructor(leaf: WorkspaceLeaf, plugin: VaultChangelog) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return CAPTURE_INBOX_VIEW_TYPE;
	}
	getDisplayText(): string {
		return "收件箱 · 待分流";
	}
	getIcon(): string {
		return "inbox";
	}

	async onOpen(): Promise<void> {
		this.closed = false;
		this.registerEvent(this.app.vault.on("create", () => this.refreshDebounced()));
		this.registerEvent(this.app.vault.on("delete", () => this.refreshDebounced()));
		this.registerEvent(this.app.vault.on("rename", () => this.refreshDebounced()));
		this.registerEvent(
			this.app.metadataCache.on("changed", () => this.refreshDebounced()),
		);
		this.render();
	}

	async onClose(): Promise<void> {
		this.closed = true;
		// 面板持 document 级监听，必须显式卸载，否则视图关闭后监听泄漏
		this.refactorPanel?.destroy();
		this.refactorPanel = null;
		this.refactorHost = null;
		this.contentEl.empty();
	}

	/** 公开刷新（命令 / 外部调用）。 */
	refresh(): void {
		this.idx = null;
		this.cleanupItems = null;
		this.dupItems = null;
		this.dupScanning = false;
		this.cleanupSelected.clear();
		this.render();
	}

	private cfg() {
		return ensureCaptureSettings(this.plugin.settings);
	}

	private rules(): ClassifyRule[] {
		return captureRules(this.plugin);
	}

	private index(): ExistingIndex {
		if (!this.idx) this.idx = collectExistingIndex(this.app);
		return this.idx;
	}

	// ── 渲染入口 ────────────────────────────────────────────

	private render(): void {
		if (this.closed) return;
		const { contentEl } = this;
		// 目标笔记已被删除/移走 → 自动退出重构，避免面板对着不存在的文件操作
		if (this.refactorFile && !this.app.vault.getAbstractFileByPath(this.refactorFile.path)) {
			new Notice("该笔记已不存在，已退出重构", NOTICE_NORMAL);
			this.closeRefactor();
		}
		contentEl.empty();
		contentEl.addClass("vc-capture-view");
		this.searchInput = null;
		// 重构模式：主区换成大纲面板（复用 host → 切列表/回来时选区还在）
		if (this.refactorFile) {
			this.renderRefactorMode(contentEl);
			return;
		}
		if (this.mode === "preview") {
			this.renderPreview(contentEl);
			return;
		}
		this.renderList(contentEl);
		// 重构完成 → 自动进入分流预览（规则命中的列出来，确认后才执行）
		if (this.autoTriage) {
			this.autoTriage = false;
			this.startAutoArchive();
		}
	}

	private renderList(contentEl: HTMLElement): void {
		const cfg = this.cfg();
		const root = normCaptureRoot(cfg.root);
		const dismissed = new Set(cfg.dismissed);
		const all = collectCaptureItems(this.app, root, cfg.waystation).sort(
			(a, b) => b.mtime - a.mtime,
		);
		// 未处理 = 收件箱里除「中转站」外的（被忽略的按开关隐藏）；已处理 = 中转站里的
		const pendingAll = all.filter(
			(i) => !i.processed && (this.showDismissed || !dismissed.has(i.file.path)),
		);
		const doneAll = all.filter((i) => i.processed);

		const rules = this.rules();
		const suggests = suggestForFiles(
			this.app,
			all.map((i) => i.file),
			rules,
			this.plugin.settings.excludedTags ?? [],
			this.index(),
		);

		// 搜索过滤：名称 / 路径 / 建议目标 / 规则名（两段共用）
		const q = this.query.trim().toLowerCase();
		const hit = (i: CaptureItem): boolean => {
			if (!q) return true;
			const s = suggests.get(i.file.path);
			return (
				i.file.basename.toLowerCase().includes(q) ||
				i.file.path.toLowerCase().includes(q) ||
				(s ? `${s.to} ${s.ruleName}`.toLowerCase().includes(q) : false)
			);
		};
		const pending = pendingAll.filter(hit);
		const done = doneAll.filter(hit);

		// 选中集合里已被过滤掉的，清掉（批量只作用于未处理）
		const visSet = new Set(pending.map((i) => i.file.path));
		for (const p of [...this.selected]) if (!visSet.has(p)) this.selected.delete(p);

		this.currentVisible = pending;
		this.currentSuggests = suggests;
		const sugCount = pending.filter((i) => suggests.has(i.file.path)).length;
		const hiddenCount = all.filter((i) => !i.processed && dismissed.has(i.file.path)).length;

		this.renderHint(contentEl, root, rules, pendingAll.length, suggests.size);
		this.renderBar(contentEl, root, pending.length, done.length, hiddenCount, sugCount);
		this.renderCleanupSection(contentEl);

		if (all.length === 0) {
			contentEl.appendChild(
				buildEmptyState({
					icon: "inbox",
					text: "收件箱是空的",
					sub: "点左侧 ribbon 或上方「新建」，一键生成今日文档",
				}),
			);
			return;
		}
		if (pending.length === 0 && done.length === 0) {
			contentEl.appendChild(
				buildEmptyState({
					icon: "search",
					text: `没有匹配「${this.query}」的笔记`,
					sub: "清空搜索框即可看到全部",
				}),
			);
			return;
		}

		const listEl = contentEl.createDiv({ cls: "vc-capture-list" });

		// ── 未处理段 ──────────────────────────────────────────
		if (pending.length > 0) {
			const sec = listEl.createDiv({ cls: "vc-capture-section" });
			const head = sec.createDiv({ cls: "vc-capture-section-head" });
			head.createSpan({
				cls: "vc-capture-section-title",
				text: `未处理 · ${pending.length}`,
			});
			head.createSpan({
				cls: "vc-capture-section-sub",
				text: this.groupBy === "folder" ? "按收件箱文件夹分组" : "按日期分组（年月）",
			});
			const body = sec.createDiv({ cls: "vc-capture-section-body" });
			for (const [key, items] of groupPending(pending, this.groupBy)) {
				const group = body.createDiv({ cls: "vc-capture-group" });
				group.createDiv({ cls: "vc-capture-group-head", text: key });
				for (const it of items) {
					this.renderRow(group, it, dismissed, suggests.get(it.file.path));
				}
			}
		}

		// ── 已处理段（中转站）─────────────────────────────────
		if (done.length > 0) {
			this.renderDoneSection(listEl, done, dismissed, suggests, root, cfg.waystation);
		}

		this.enableArrowNav(listEl);
		if (this.selected.size > 0) this.renderBatchBar(contentEl);
		this.restoreSearchFocus();
	}

	/**
	 * 已处理段：内容来自「中转站」子文件夹，按中转站下的一级目录分组（= 按去向分组），
	 * 默认展开、可折叠。每行给「送到目标 / 放回 / 忽略」。
	 */
	private renderDoneSection(
		listEl: HTMLElement,
		done: CaptureItem[],
		dismissed: Set<string>,
		suggests: Map<string, CaptureSuggestion>,
		root: string,
		waystation: string,
	): void {
		const sec = listEl.createDiv({ cls: "vc-capture-section is-done" });
		const head = sec.createDiv({ cls: "vc-capture-section-head is-clickable" });
		head.setAttribute("role", "button");
		head.setAttribute("tabindex", "0");
		head.setAttribute("aria-expanded", String(this.processedOpen));
		head.createSpan({
			cls: "vc-capture-section-caret",
			text: this.processedOpen ? "▾" : "▸",
		});
		head.createSpan({ cls: "vc-capture-section-title", text: `已处理 · ${done.length}` });
		head.createSpan({
			cls: "vc-capture-section-sub",
			text: `中转站：${waystationFolder(root, waystation)}`,
		});
		const toggle = () => {
			this.processedOpen = !this.processedOpen;
			this.render();
		};
		head.addEventListener("click", toggle);
		head.addEventListener("keydown", (e) => {
			if (e.key !== "Enter" && e.key !== " ") return;
			e.preventDefault();
			toggle();
		});
		if (!this.processedOpen) return;

		const body = sec.createDiv({ cls: "vc-capture-section-body" });
		const multi = new Set(done.map((i) => i.folder)).size > 1;
		const groups: Array<[string, CaptureItem[]]> = multi
			? groupPending(done, "folder")
			: [["" as string, done]];
		for (const [key, items] of groups) {
			const group = body.createDiv({ cls: "vc-capture-group" });
			group.createDiv({
				cls: "vc-capture-group-head",
				text: key ? `发往 ${key}` : "（未指定去向）",
			});
			for (const it of items) {
				this.renderRow(group, it, dismissed, suggests.get(it.file.path));
			}
		}
	}

	/**
	 * 规则配置体检提示。目的是让「为什么一条建议都没有」立刻自解释，
	 * 尤其是 `recurse=false` 那个坑（作用域≡捕获箱但不含子文件夹 → 箱内文件永远 out-of-scope）。
	 */
	private renderHint(
		parent: HTMLElement,
		root: string,
		rules: ClassifyRule[],
		shown: number,
		suggestCount: number,
	): void {
		if (shown === 0) return;
		// 压成一行（BX-16）：原来是一整块灰底多行说明，首屏被它吃掉一大截。
		// 一行短句 + 「去配置 ›」，完整说明放 title；点击直接开分流规则面板（BH-29）。
		let short = "";
		let full = "";
		let act = "";
		if (rules.length === 0) {
			short = "还没有启用的分类规则";
			full = "还没有启用的分类规则。没规则时收件箱只能手动处理或「忽略」——"
				+ "点这里新建一条（名称 / 标签 / 属性任一命中即可自动分流）。";
			act = "去配置 ›";
		} else {
			const bad = misconfiguredBoxRules(rules, root);
			if (bad.length > 0) {
				short = `${bad.length} 条规则未勾选「含子文件夹」`;
				full = `有 ${bad.length} 条规则作用于 ${root} 但未勾选「含子文件夹」，`
					+ `对 ${root}/<年份>/xxx.md 会永远判为超出作用域 —— 建议勾选它。`;
				act = "去勾选 ›";
			} else if (suggestCount === 0) {
				short = "规则未命中这些文件";
				full = "规则未命中这些文件：检查规则的「作用域」是否覆盖收件箱、以及匹配条件（名称/标签/属性）。";
				act = "看规则 ›";
			}
		}
		if (!short) return;

		const el = parent.createDiv({ cls: "vc-capture-hint is-compact" });
		el.setAttribute("role", "button");
		el.setAttribute("tabindex", "0");
		el.setAttribute("aria-label", `${short}，打开分流规则`);
		el.title = full;
		const icon = el.createSpan({ cls: "vc-capture-hint-icon" });
		setIcon(icon, "alert-triangle");
		el.createSpan({ cls: "vc-capture-hint-text", text: short });
		el.createSpan({ cls: "vc-capture-hint-act", text: act });

		const open = () => this.openRules();
		el.addEventListener("click", open);
		el.addEventListener("keydown", (e) => {
			if (e.key !== "Enter" && e.key !== " ") return;
			e.preventDefault();
			open();
		});
	}

	private renderBar(
		parent: HTMLElement,
		root: string,
		visibleCount: number,
		doneCount: number,
		hiddenCount: number,
		sugCount: number,
	): void {
		const bar = parent.createDiv({ cls: "vc-capture-bar" });
		// VC-09：独立卡片头，收起态落 settings.headCollapsed["captureInbox"]
		const collapsed = isHeadCollapsed(this.plugin, "captureInbox");
		bar.toggleClass("is-head-collapsed", collapsed);

		// ── 第 1 行：标题 + 新建 ──
		const row1 = bar.createDiv({ cls: "vc-capture-bar-row" });
		const foldBtn = row1.createEl("button", { cls: "vc-capture-bar-toggle" });
		foldBtn.type = "button";
		foldBtn.title = collapsed ? "展开头部" : "折叠头部";
		foldBtn.setAttribute("aria-label", collapsed ? "展开头部" : "折叠头部");
		const foldIco = foldBtn.createSpan({ cls: "vc-capture-bar-ico" });
		setIcon(foldIco, collapsed ? "chevron-right" : "chevron-down");
		foldBtn.addEventListener("click", () => {
			const next = !isHeadCollapsed(this.plugin, "captureInbox");
			setHeadCollapsed(this.plugin, "captureInbox", next);
			bar.toggleClass("is-head-collapsed", next);
			setIcon(foldIco, next ? "chevron-right" : "chevron-down");
			const label = next ? "展开头部" : "折叠头部";
			foldBtn.title = label;
			foldBtn.setAttribute("aria-label", label);
		});
		const titleWrap = row1.createDiv({ cls: "vc-capture-title-wrap" });
		titleWrap.createDiv({
			cls: "vc-capture-title",
			text: `待分流 ${visibleCount}`,
		});
		if (doneCount > 0) {
			titleWrap
				.createDiv({ cls: "vc-capture-title-done", text: `已处理 ${doneCount}` })
				.title = `已处理的笔记在「中转站」子文件夹里，可在列表下半段展开处理`;
		}
		const title = titleWrap.createDiv({ cls: "vc-capture-title-path", text: `收件箱：${root}` });
		title.title = `收件箱根目录：${root}`;
		this.mkBtn(row1, "新建", () => void createInCaptureBox(this.plugin), true, false);

		// ── 第 2 行：搜索独占一行（原来与按钮同排，窄屏被右边缘裁掉）──
		const row2 = bar.createDiv({ cls: "vc-capture-bar-row" });
		// 搜索：打开即聚焦 + 重绘后还原焦点与光标（仿 link-health 的焦点还原做法）
		const input = row2.createEl("input", {
			cls: "vc-capture-search",
			type: "search",
		});
		input.placeholder = "过滤名称 / 建议目标 / 规则…";
		input.value = this.query;
		input.setAttribute("aria-label", "过滤收件箱");
		input.addEventListener("input", () => {
			this.query = input.value;
			this.refocusSearch = true;
			this.searchDebounced();
		});
		this.searchInput = input;

		// ── 第 3 行：工具（≤6 个可见控件，低频项进「⋯」）──
		const row3 = bar.createDiv({ cls: "vc-capture-bar-row is-tools" });

		// 自动分流：手动按钮，且一定先进预览态
		const auto = this.mkBtn(
			row3,
			sugCount > 0 ? `自动分流（预览）${sugCount}` : "自动分流（预览）",
			() => this.startAutoArchive(),
			true,
			sugCount === 0,
		);
		auto.title = sugCount > 0
			? `把这 ${sugCount} 篇有建议的笔记按规则移动；先看预览再确认`
			: "当前没有笔记被分类规则命中，无可分流项";

		// 全选 / 取消全选
		const allSel = visibleCount > 0
			&& this.currentVisible.every((i) => this.selected.has(i.file.path));
		this.mkBtn(row3, allSel ? "取消全选" : "全选", () => {
			if (allSel) {
				this.selected.clear();
			} else {
				for (const i of this.currentVisible) this.selected.add(i.file.path);
			}
			this.render();
		}, false, visibleCount === 0);

		// 未处理段分组方式切换（2026-10-12 用户要求：按收件箱文件夹 / 按日期 二选一）
		const gb = this.mkBtn(
			row3,
			this.groupBy === "folder" ? "分组：文件夹" : "分组：日期",
			() => {
				this.groupBy = this.groupBy === "folder" ? "date" : "folder";
				this.render();
			},
			false,
			false,
		);
		gb.title =
			this.groupBy === "folder"
				? "当前按收件箱里的一级子文件夹分组（点一下改为按年月）"
				: "当前按年月分组（点一下改为按收件箱文件夹）";

		if (hiddenCount > 0) {
			this.mkBtn(
				row3,
				this.showDismissed ? "隐藏已忽略" : `已忽略 ${hiddenCount}`,
				() => {
					this.showDismissed = !this.showDismissed;
					this.render();
				},
				false,
				false,
			);
		}

		// 低频项收进「⋯」：分流规则（新入口）/ 清理空目录 / 刷新
		buildMoreButton(
			row3,
			[
				{
					label: "分流规则…",
					icon: "filter",
					onClick: () => this.openRules(),
				},
				{
					label: "清理空目录",
					icon: "trash",
					group: "maintain",
					onClick: () => void this.cleanEmptyFolders(),
				},
				{
					label: "刷新",
					icon: "refresh-cw",
					group: "maintain",
					onClick: () => this.refresh(),
				},
			],
			{ ariaLabel: "更多操作：分流规则 / 清理空目录 / 刷新" },
		);
	}

	// ── 待清理分区（2026-11-02）：收件箱 + 垃圾站 ──
	// 复用 core/cleanup-scan 的纯判定（与未完成笔记视图同一套排除 / 空文件 / 待废弃口径）。
	// 默认折叠、展开才扫描全库（不每次渲染都扫）；删除一律进 Obsidian 回收站（可恢复）。

	private computeCleanup(): CleanupItem[] {
		const inc =
			this.plugin.settings.incompleteNotes ?? DEFAULT_SETTINGS.incompleteNotes;
		const exCfg: CleanupExcludeCfg = {
			excludeFolders: inc.excludeFolders ?? [],
			excludeTags: inc.excludeTags ?? [],
			ignoredPaths: inc.ignoredPaths ?? [],
		};
		const ignored = new Set(this.cfg().cleanupIgnored);
		const out: CleanupItem[] = [];
		for (const f of this.app.vault.getMarkdownFiles()) {
			if (ignored.has(f.path)) continue;
			const fm = (this.app.metadataCache?.getFileCache?.(f) as
				| { frontmatter?: Record<string, unknown> }
				| null
				| undefined)?.frontmatter ?? null;
			const words = getNoteWordCount(this.app, f);
			const c = toCleanupCandidate(
				{
					path: f.path,
					size: f.stat?.size,
					words,
					frontmatter: fm,
					tags: getNoteTags(this.app, f),
				},
				exCfg,
			);
			if (c) {
				out.push({
					file: f,
					empty: c.empty,
					deprecated: c.deprecated,
					words: c.words,
					size: c.size ?? 0,
				});
			}
		}
		return out;
	}

	/** 待清理：顶部固定分区，默认折叠。折叠时只显示标题（不扫描）。 */
	private renderCleanupSection(parent: HTMLElement): void {
		const sec = parent.createDiv({ cls: "vc-capture-section is-cleanup" });
		const head = sec.createDiv({ cls: "vc-capture-section-head is-clickable" });
		head.setAttribute("role", "button");
		head.setAttribute("tabindex", "0");
		head.setAttribute("aria-expanded", String(this.cleanupOpen));
		const count = this.cleanupItems?.length ?? null;
		head.createSpan({ cls: "vc-capture-section-caret", text: this.cleanupOpen ? "▾" : "▸" });
		head.createSpan({
			cls: "vc-capture-section-title",
			text: count === null ? "待清理" : `待清理 · ${count}`,
		});
		head.createSpan({
			cls: "vc-capture-section-sub",
			text:
				count === null
					? "展开后扫描全库（空文件 / 待废弃 / 重复文件）"
					: "空文件 + 待废弃 + 重复文件（删除 / 合并去重进回收站，可恢复）",
		});
		const toggle = () => {
			this.cleanupOpen = !this.cleanupOpen;
			this.render();
		};
		head.addEventListener("click", toggle);
		head.addEventListener("keydown", (e) => {
			if (e.key !== "Enter" && e.key !== " ") return;
			e.preventDefault();
			toggle();
		});
		if (!this.cleanupOpen) return;

		if (!this.cleanupItems) this.cleanupItems = this.computeCleanup();
		const items = this.cleanupItems;
		const empties = items.filter((i) => i.empty);
		const deps = items.filter((i) => i.deprecated);
		const body = sec.createDiv({ cls: "vc-capture-section-body" });
		this.renderCleanupGroup(body, "空文件", empties);
		this.renderCleanupGroup(body, "待废弃", deps);
		this.renderCleanupDuplicates(body);
		this.renderCleanupBatchBar(body);
		if (
			empties.length === 0 &&
			deps.length === 0 &&
			this.dupItems !== null &&
			this.dupItems.length === 0
		) {
			body.createDiv({
				cls: "vc-capture-empty-mini",
				text: "没有空文件、待废弃或重复文件 🎉",
			});
		}
	}

	private renderCleanupGroup(parent: HTMLElement, title: string, items: CleanupItem[]): void {
		if (items.length === 0) return;
		const g = parent.createDiv({ cls: "vc-capture-group" });
		g.createDiv({ cls: "vc-capture-group-head", text: `${title} · ${items.length}` });
		for (const it of items) this.renderCleanupRow(g, it);
	}

	/** 待清理批量勾选框：选中进 cleanupSelected，重渲染以刷新批量栏与高亮。 */
	private addCleanupCheck(parent: HTMLElement, path: string, name: string): void {
		const chk = parent.createEl("input", { cls: "vc-capture-check", type: "checkbox" });
		chk.checked = this.cleanupSelected.has(path);
		chk.dataset.scope = "cleanup";
		chk.dataset.path = path;
		chk.setAttribute("aria-label", `选择 ${name} 用于批量清理`);
		chk.addEventListener("click", (e) => e.stopPropagation());
		chk.addEventListener("change", () => {
			if (chk.checked) this.cleanupSelected.add(path);
			else this.cleanupSelected.delete(path);
			this.render();
			this.restoreCheckFocus("cleanup", path);
		});
	}

	/**
	 * 重渲染（render() 里 contentEl.empty()）会丢焦点，键盘用户勾选后 Tab 会从头开始。
	 * 重渲染后按 scope+path 把焦点还给刚勾选的复选框。scope 用固定字面量，避免选择器转义问题。
	 */
	private restoreCheckFocus(scope: string, path: string): void {
		const nodes = this.contentEl.querySelectorAll<HTMLInputElement>(
			`input.vc-capture-check[data-scope="${scope}"]`,
		);
		for (const el of Array.from(nodes)) {
			if (el.dataset.path === path) {
				el.focus({ preventScroll: true });
				return;
			}
		}
	}

	/** 待清理批量操作栏：有选中时才出现（底部 sticky）。复用到既有 .vc-capture-batchbar 样式。 */
	private renderCleanupBatchBar(parent: HTMLElement): void {
		if (this.cleanupSelected.size === 0) return;
		// 与「待分流」批量栏互斥：避免两条 sticky 栏叠在底部；待分流有选择时优先显示那段
		if (this.selected.size > 0) return;
		const bar = parent.createDiv({ cls: "vc-capture-batchbar" });
		bar.createDiv({
			cls: "vc-capture-batch-count",
			text: `已选 ${this.cleanupSelected.size} 项（待清理）`,
		});
		this.mkBtn(bar, "清理选中（进回收站）", () => void this.batchCleanupSelected(), true, false);
		this.mkBtn(bar, "取消选择", () => this.clearCleanupSelection(), false, false);
	}

	private async batchCleanupSelected(): Promise<void> {
		const paths = [...this.cleanupSelected];
		if (paths.length === 0) return;
		// P2（2026-11-03）：批量清理加「数量上限 + 二次确认」。
		// 上限沿用插件内既有口径（自动整理 maxMoves 默认 200）—— 一把删几百篇时手滑代价太大。
		// 注意：这里的删除走 vault.delete(f, true) = **进 Obsidian 回收站，可恢复**，
		// 所以确认框要说清"可恢复"，别写成"永久删除"吓唬用户。
		if (paths.length > CLEANUP_BATCH_LIMIT) {
			new Notice(
				`一次最多清理 ${CLEANUP_BATCH_LIMIT} 项（当前选中 ${paths.length} 项）。` +
				`请分批选择 —— 误删整批的代价太大。`,
				NOTICE_IMPORTANT,
			);
			return;
		}
		const confirmed = await confirmAction(
			this.app,
			`将把 ${paths.length} 项移入回收站（进 Obsidian 回收站，**可恢复**）：\n` +
				paths.slice(0, 8).join("\n") +
				(paths.length > 8 ? `\n… 另有 ${paths.length - 8} 项` : ""),
			{
				title: "确认批量清理",
				confirmText: `清理 ${paths.length} 项`,
				cancelText: "取消",
			},
		);
		if (!confirmed) return;
		let ok = 0;
		let fail = 0;
		for (const p of paths) {
			const f = this.app.vault.getFileByPath(p);
			if (!f) {
				fail++;
				continue;
			}
			try {
				await this.app.vault.delete(f, true);
				ok++;
			} catch {
				fail++;
			}
		}
		if (ok > 0)
			new Notice(`已批量清理 ${ok} 项（移入回收站，可恢复）`, NOTICE_NORMAL);
		if (fail > 0) new Notice(`${fail} 项清理失败`, NOTICE_IMPORTANT);
		this.cleanupSelected.clear();
		this.cleanupItems = null;
		this.dupItems = null;
		this.render();
	}

	private clearCleanupSelection(): void {
		this.cleanupSelected.clear();
		this.render();
	}

	private renderCleanupRow(parent: HTMLElement, it: CleanupItem): void {
		const row = parent.createDiv({ cls: "vc-capture-row" });
		row.setAttribute("role", "button");
		row.setAttribute("tabindex", "0");
		if (this.cleanupSelected.has(it.file.path)) row.addClass("is-selected");
		this.addCleanupCheck(row, it.file.path, it.file.basename);
		const body = row.createDiv({ cls: "vc-capture-body" });
		const main = body.createDiv({ cls: "vc-capture-main" });
		main.createDiv({ cls: "vc-capture-name", text: it.file.basename }).title = it.file.basename;
		const badges: string[] = [sizeText(it.size)];
		if (it.empty) badges.push("空文件");
		if (it.deprecated) badges.push("待废弃");
		main.createDiv({ cls: "vc-capture-meta", text: badges.join(" · ") });

		const acts = body.createDiv({ cls: "vc-capture-acts" });
		const del = this.mkBtn(acts, "删除", () => void this.deleteToTrash(it.file), true, false);
		del.title = "移入 Obsidian 回收站（可恢复），不会硬删除";
		buildMoreButton(
			acts,
			[
				{
					label: "打开",
					icon: "file-text",
					onClick: () => void this.openFile(it.file),
				},
				{
					label: "忽略（从待清理隐藏）",
					icon: "eye-off",
					group: "hide",
					onClick: () => void this.ignoreCleanup(it.file.path),
				},
			],
			{ ariaLabel: `更多操作：${it.file.basename}` },
		);

		row.addEventListener("click", (e) => {
			if ((e.target as HTMLElement).closest("button,input")) return;
			void this.openFile(it.file);
		});
		row.addEventListener("keydown", (e) => {
			if ((e.target as HTMLElement) !== row) return;
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				void this.openFile(it.file);
			}
		});
	}

	private async deleteToTrash(file: TFile): Promise<void> {
		try {
			await this.app.vault.delete(file, true);
			new Notice(`已移入回收站：${file.basename}`, NOTICE_NORMAL);
		} catch (e) {
			new Notice(
				`删除失败：${e instanceof Error ? e.message : String(e)}`,
				NOTICE_IMPORTANT,
			);
		}
		this.cleanupSelected.delete(file.path);
		this.cleanupItems = null;
		this.render();
	}

	// ── 待清理：重复文件（第三块，异步扫描）──
	// 复用 core/duplicate-detect 的内容哈希判定（带落盘缓存），纳入「精确重复 + 近似重复（≥92%）」。
	// 展开待清理分区时才触发扫描；删除一律进回收站（可恢复）。

	private async computeDuplicates(): Promise<void> {
		const inc =
			this.plugin.settings.incompleteNotes ?? DEFAULT_SETTINGS.incompleteNotes;
		const exCfg: CleanupExcludeCfg = {
			excludeFolders: inc.excludeFolders ?? [],
			excludeTags: inc.excludeTags ?? [],
			ignoredPaths: inc.ignoredPaths ?? [],
		};
		const ignored = new Set(this.cfg().cleanupIgnored);
		try {
			const clusters = await detectDuplicates(this.app, {
				includeApproximate: true, // 纳入近似重复（≥92% 相似）；簇头会标注「近似重复 XX%」
				includeDeleted: false, // 垃圾站只管现存文件
				cacheEnabled: true,
				cacheDir: ".repo-dashboard",
			});
			this.dupItems = filterDupClusters(clusters, ignored, exCfg) as DuplicateCluster[];
		} catch (e) {
			new Notice(
				`重复文件扫描失败：${e instanceof Error ? e.message : String(e)}`,
				NOTICE_IMPORTANT,
			);
			this.dupItems = [];
		} finally {
			this.dupScanning = false;
			this.render();
		}
	}

	/** 重复文件组：扫描中显示占位，完成后逐簇渲染；整组可「合并去重」。 */
	private renderCleanupDuplicates(parent: HTMLElement): void {
		const group = parent.createDiv({ cls: "vc-capture-group" });
		if (this.dupItems === null && !this.dupScanning) {
			this.dupScanning = true;
			group.createDiv({ cls: "vc-capture-group-head", text: "重复文件" });
			group.createDiv({ cls: "vc-capture-empty-mini", text: "重复文件：扫描中…" });
			void this.computeDuplicates();
			return;
		}
		if (this.dupItems === null) {
			group.createDiv({ cls: "vc-capture-group-head", text: "重复文件" });
			group.createDiv({ cls: "vc-capture-empty-mini", text: "重复文件：扫描中…" });
			return;
		}
		group.createDiv({
			cls: "vc-capture-group-head",
			text: `重复文件 · ${this.dupItems.length}`,
		});
		if (this.dupItems.length === 0) {
			group.createDiv({
				cls: "vc-capture-empty-mini",
				text: "没有重复文件 🎉",
			});
			return;
		}
		for (const c of this.dupItems) this.renderDupCluster(group, c);
	}

	private renderDupCluster(parent: HTMLElement, c: DuplicateCluster): void {
		const baseName = (p: string): string => p.split("/").pop() ?? p;
		const wrap = parent.createDiv({ cls: "vc-capture-dup" });
		const head = wrap.createDiv({ cls: "vc-capture-row vc-capture-dup-head" });
		head.setAttribute("role", "button");
		head.setAttribute("tabindex", "0");
		const body = head.createDiv({ cls: "vc-capture-body" });
		const main = body.createDiv({ cls: "vc-capture-main" });
		const label = c.exact
			? "内容完全相同"
			: `近似重复 ${Math.round((c.similarity ?? 0) * 100)}%`;
		main.createDiv({ cls: "vc-capture-name", text: `${label} · ${c.items.length} 份` });
		main.createDiv({
			cls: "vc-capture-meta",
			text: `保留 ${baseName(c.items[0].path)}，其余进回收站`,
		});
		const acts = body.createDiv({ cls: "vc-capture-acts" });
		const merge = this.mkBtn(
			acts,
			"合并去重",
			() => void this.dedupeCluster(c),
			true,
			false,
		);
		merge.title = "差异并回首份，其余移入回收站（可恢复）";
		const list = wrap.createDiv({ cls: "vc-capture-dup-list" });
		for (let i = 0; i < c.items.length; i++) {
			const f = this.app.vault.getFileByPath(c.items[i].path);
			if (f) this.renderDupRow(list, f, i === 0, c.items[0].path);
		}
	}

	private renderDupRow(parent: HTMLElement, file: TFile, isKeep: boolean, keepPath: string): void {
		const row = parent.createDiv({
			cls: `vc-capture-row${isKeep ? " is-keep" : ""}`,
		});
		row.setAttribute("role", "button");
		row.setAttribute("tabindex", "0");
		// 批量勾选只作用于「冗余份」：保留份是去重后的留存，不允许被批量删
		if (!isKeep) {
			if (this.cleanupSelected.has(file.path)) row.addClass("is-selected");
			this.addCleanupCheck(row, file.path, file.basename);
		}
		const body = row.createDiv({ cls: "vc-capture-body" });
		const main = body.createDiv({ cls: "vc-capture-main" });
		main.createDiv({ cls: "vc-capture-name", text: file.basename });
		main.createDiv({
			cls: "vc-capture-meta",
			text: [sizeText(file.stat?.size ?? 0), isKeep ? "保留份" : "冗余份"].join(" · "),
		});
		const acts = body.createDiv({ cls: "vc-capture-acts" });
		if (!isKeep) {
			const del = this.mkBtn(acts, "去重", () => void this.dedupeFile(file, keepPath), true, false);
			del.title = "差异并回保留份，冗余份移入回收站（可恢复）";
		}
		buildMoreButton(
			acts,
			[
				{
					label: "打开",
					icon: "file-text",
					onClick: () => void this.openFile(file),
				},
				{
					label: "忽略（从待清理隐藏）",
					icon: "eye-off",
					group: "hide",
					onClick: () => void this.ignoreCleanup(file.path),
				},
			],
			{ ariaLabel: `更多操作：${file.basename}` },
		);
		row.addEventListener("click", (e) => {
			if ((e.target as HTMLElement).closest("button,input")) return;
			void this.openFile(file);
		});
		row.addEventListener("keydown", (e) => {
			if ((e.target as HTMLElement) !== row) return;
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				void this.openFile(file);
			}
		});
	}

	private async dedupeFile(file: TFile, keepPath: string): Promise<void> {
		const keepFile = this.app.vault.getFileByPath(keepPath);
		// 保留份已不在：直接把冗余份移入回收站（避免孤立），不再尝试合并
		if (!keepFile) {
			try {
				await this.app.vault.delete(file, true);
				new Notice(`已去重（移入回收站）：${file.basename}`, NOTICE_NORMAL);
			} catch (e) {
				new Notice(
					`去重失败：${e instanceof Error ? e.message : String(e)}`,
					NOTICE_IMPORTANT,
				);
			}
			this.cleanupSelected.delete(file.path);
			this.dupItems = null;
			this.render();
			return;
		}
		try {
			const keepContent = await this.app.vault.read(keepFile);
			const redContent = await this.app.vault.read(file);
			// merge-to-keep：把冗余份与保留份不完全相同的行并回保留份（含保留份本身，
			// 否则 paths.length<=1 会被纯函数短路而漏合并）。精确重复则无独有行，结果等同保留份。
			const merged = mergeClusterContent(
				{ [keepPath]: keepContent, [file.path]: redContent },
				[keepPath, file.path],
				keepPath,
				"merge-to-keep",
			);
			await this.app.vault.modify(keepFile, merged);
			await this.app.vault.delete(file, true);
			new Notice(
				`已去重：差异已并回「${keepFile.basename}」，冗余份移入回收站（可恢复）：${file.basename}`,
				NOTICE_NORMAL,
			);
		} catch (e) {
			new Notice(
				`去重失败：${e instanceof Error ? e.message : String(e)}`,
				NOTICE_IMPORTANT,
			);
		}
		this.cleanupSelected.delete(file.path);
		this.dupItems = null;
		this.render();
	}

	private async dedupeCluster(c: DuplicateCluster): Promise<void> {
		const baseName = (p: string): string => p.split("/").pop() ?? p;
		const keepPath = c.items[0].path;
		const keepFile = this.app.vault.getFileByPath(keepPath);
		const redundant = c.items.slice(1);
		if (!keepFile) {
			new Notice(`合并去重失败：保留份「${baseName(keepPath)}」已不存在`, NOTICE_IMPORTANT);
			return;
		}
		// 读取全部成员内容
		const contents: Record<string, string> = {};
		for (const it of c.items) {
			const f = this.app.vault.getFileByPath(it.path);
			if (!f) {
				new Notice(`合并去重失败：成员「${baseName(it.path)}」已不存在`, NOTICE_IMPORTANT);
				return;
			}
			try {
				contents[it.path] = await this.app.vault.read(f);
			} catch {
				new Notice(`合并去重失败：读取「${baseName(it.path)}」出错`, NOTICE_IMPORTANT);
				return;
			}
		}
		// 先把差异行并回保留份；合并失败则整组不动，避免丢内容
		let merged: string;
		try {
			// 传入全部成员（含保留份），否则 2 成员簇会被纯函数短路而漏合并
			merged = mergeClusterContent(
				contents,
				[keepPath, ...redundant.map((r) => r.path)],
				keepPath,
				"merge-to-keep",
			);
		} catch (e) {
			new Notice(`合并去重失败：${e instanceof Error ? e.message : String(e)}`, NOTICE_IMPORTANT);
			return;
		}
		try {
			await this.app.vault.modify(keepFile, merged);
		} catch (e) {
			new Notice(
				`合并去重失败（写入保留份）：${e instanceof Error ? e.message : String(e)}`,
				NOTICE_IMPORTANT,
			);
			return;
		}
		// 合并成功，冗余份移入回收站
		let ok = 0;
		let fail = 0;
		for (const r of redundant) {
			const f = this.app.vault.getFileByPath(r.path);
			if (!f) {
				fail++;
				continue;
			}
			this.cleanupSelected.delete(r.path);
			try {
				await this.app.vault.delete(f, true);
				ok++;
			} catch {
				fail++;
			}
		}
		if (ok > 0)
			new Notice(
				`已合并去重：${ok} 份差异已并回「${baseName(keepPath)}」，冗余份移入回收站（可恢复）`,
				NOTICE_NORMAL,
			);
		if (fail > 0) new Notice(`${fail} 份去重失败`, NOTICE_IMPORTANT);
		this.dupItems = null;
		this.render();
	}

	private async ignoreCleanup(path: string): Promise<void> {
		const cfg = this.cfg();
		if (!cfg.cleanupIgnored.includes(path)) {
			cfg.cleanupIgnored = [...cfg.cleanupIgnored, path];
			await this.plugin.saveSettings().catch(() => {});
		}
		this.cleanupItems = null;
		this.cleanupSelected.delete(path);
		// 重复文件：摘掉被忽略的成员；整簇不足 2 份则丢弃（不重新全库扫描，直接裁缓存）
		if (this.dupItems) {
			this.dupItems = this.dupItems
				.map((c) => ({
					...c,
					items: c.items.filter((it) => it.path !== path),
				}))
				.filter((c) => c.items.length >= 2);
		}
		this.render();
	}

	/** 视图内设置分流规则（BH-29：不必跳设置页）。 */
	private openRules(): void {
		new CaptureRulesModal(this.app, this.plugin, () => {
			this.idx = null;
			this.render();
		}).open();
	}

	private mkBtn(
		parent: HTMLElement,
		text: string,
		onClick: () => void,
		cta: boolean,
		disabled = false,
	): HTMLButtonElement {
		const b = parent.createEl("button", {
			text,
			cls: `vc-capture-btn${cta ? " vc-capture-cta" : ""}`,
		});
		if (disabled) b.disabled = true;
		b.addEventListener("click", (e) => {
			e.stopPropagation();
			if (!disabled) onClick();
		});
		return b;
	}

	private renderRow(
		parent: HTMLElement,
		it: CaptureItem,
		dismissed: Set<string>,
		sug: CaptureSuggestion | undefined,
	): void {
		const row = parent.createDiv({ cls: "vc-capture-row" });
		row.setAttribute("role", "button");
		row.setAttribute("tabindex", "0");
		row.setAttribute("aria-label", `打开 ${it.file.basename}`);
		if (this.selected.has(it.file.path)) row.addClass("is-selected");
		if (it.processed) row.addClass("is-done");

		// 批量勾选只作用于未处理段（已处理是一次性动作，没有"批量处理中转站"）
		if (!it.processed) {
			const chk = row.createEl("input", { cls: "vc-capture-check", type: "checkbox" });
			chk.checked = this.selected.has(it.file.path);
			chk.dataset.scope = "flow";
			chk.dataset.path = it.file.path;
			chk.setAttribute("aria-label", `选择 ${it.file.basename}`);
			chk.addEventListener("click", (e) => e.stopPropagation());
			chk.addEventListener("change", () => {
				if (chk.checked) this.selected.add(it.file.path);
				else this.selected.delete(it.file.path);
				this.render();
				this.restoreCheckFocus("flow", it.file.path);
			});
		} else {
			row.createSpan({ cls: "vc-capture-done-mark", text: "✓" }).title = "已处理（在中转站里）";
		}

		// 上下布局（BH-28）：上半 = 名称 + 时间/字数/建议落点；下半 = 操作。
		// 原来左右排时文档名被 4 颗等宽按钮挤到只剩两个字（移动端几乎读不到名字）。
		const body = row.createDiv({ cls: "vc-capture-body" });
		const main = body.createDiv({ cls: "vc-capture-main" });
		const name = main.createDiv({ cls: "vc-capture-name", text: it.file.basename });
		name.title = it.file.basename;
		const metaText =
			`${whenText(it.mtime)} · ${sizeText(it.file.stat?.size ?? 0)}` +
			(sug ? ` · → ${targetText(sug.to)}（${sug.ruleName}）` : "");
		const meta = main.createDiv({
			cls: `vc-capture-meta${sug ? " has-sug" : ""}`,
			text: metaText,
		});
		if (sug) meta.title = `建议归档到 ${sug.to}（规则：${sug.ruleName}）`;

		const acts = body.createDiv({ cls: "vc-capture-acts" });
		const ignored = dismissed.has(it.file.path);
		// 1 主 + ⋯（BX-14）：主操作按状态取，其余全部进菜单。
		// 改上下布局只救回文档名，下半行 4 颗等宽按钮在 390px 仍会挤，两步必须一起做。
		const moreItems: MoreMenuItem[] = [
			{
				label: "重构",
				icon: "split",
				onClick: () => this.openRefactor(it),
			},
		];
		if (it.processed) {
			// 已处理：主操作是「送到目标」（有建议时），其余放回 / 忽略进 ⋯
			if (sug) {
				const send = this.mkBtn(acts, "送到目标", () => void this.sendToTarget(it, sug), true, false);
				send.title = `真正移出收件箱，移动到 ${sug.to}`;
				moreItems.push({
					label: "放回未处理",
					icon: "undo-2",
					onClick: () => void this.backToPending(it),
				});
			} else {
				const back = this.mkBtn(acts, "放回", () => void this.backToPending(it), true, false);
				back.title = "挪回收件箱的年份目录，重新进入「未处理」";
			}
		} else {
			// 未处理：处理 = 挪进中转站（视图下半段「已处理」）
			const handle = this.mkBtn(acts, "处理", () => void this.handle(it, sug?.to), true, false);
			handle.title = sug
				? `挪进中转站「${targetText(sug.to)}」（之后可在「已处理」段一键送到目标）`
				: "挪进中转站，之后再决定最终去向";
			moreItems.push({
				label: "送到指定文件夹…",
				icon: "folder",
				onClick: () => this.promptMoveTo(it),
			});
		}
		moreItems.push({
			label: ignored ? "恢复（放回列表）" : "忽略（从列表隐藏）",
			icon: ignored ? "eye" : "eye-off",
			group: "hide",
			onClick: () => void this.toggleDismissed(it.file.path),
		});
		buildMoreButton(acts, moreItems, { ariaLabel: `更多操作：${it.file.basename}` });

		row.addEventListener("click", (e) => {
			if ((e.target as HTMLElement).closest("button,input")) return;
			void this.openFile(it.file);
		});
		row.addEventListener("keydown", (e) => {
			if ((e.target as HTMLElement) !== row) return;
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				void this.openFile(it.file);
			}
		});
	}

	private renderBatchBar(parent: HTMLElement): void {
		const bar = parent.createDiv({ cls: "vc-capture-batchbar" });
		bar.createDiv({
			cls: "vc-capture-batch-count",
			text: `已选 ${this.selected.size} 篇`,
		});
		this.mkBtn(bar, "归档选中（预览）", () => this.startPreviewForSelected(), true, false);
		this.mkBtn(bar, "忽略选中", () => void this.ignoreSelected(), false, false);
		this.mkBtn(bar, "清空选择", () => {
			this.selected.clear();
			this.render();
		}, false, false);
	}

	// ── 重构（收件箱 → 重构 → 自动分流，串成一条流）────────────

	private openRefactor(it: CaptureItem): void {
		if (this.refactorFile && this.refactorFile.path !== it.file.path) this.closeRefactor();
		this.refactorFile = it.file;
		this.render();
	}

	private closeRefactor(): void {
		this.refactorFile = null;
		this.refactorPanel?.destroy();
		this.refactorPanel = null;
		this.refactorHost = null;
	}

	/**
	 * 重构完成：退出重构 → 让路径索引失效 → 立刻重画（拆出的新文件马上出现在未处理段）
	 * → 自动进入分流预览。仍走既有「先预览再执行」铁律，不会直接搬文件。
	 */
	private afterRefactorDone(file: TFile): void {
		this.closeRefactor();
		new Notice(`《${file.basename}》重构完成，接下来自动分流`, NOTICE_NORMAL);
		this.idx = null;
		this.autoTriage = true;
		this.render();
	}

	private renderRefactorMode(contentEl: HTMLElement): void {
		const bar = contentEl.createDiv({ cls: "vc-capture-bar" });
		this.mkBtn(bar, "← 返回收件箱", () => {
			this.closeRefactor();
			this.render();
		}, false, false);
		bar.createDiv({
			cls: "vc-capture-title",
			text: `重构 · ${this.refactorFile?.basename ?? ""}`,
		});
		bar.createSpan({ cls: "vc-capture-title-path", text: "拆分 / 移动后自动分流" });

		const file = this.refactorFile!;
		const host = this.refactorHost;
		if (!host) {
			const fresh = contentEl.createDiv({ cls: "vc-ref-outline-host" });
			this.refactorHost = fresh;
			this.refactorPanel = new RefactorOutlinePanel(this.plugin, file, fresh, {
				showHeader: false,
				onDone: () => this.afterRefactorDone(file),
			});
			void this.refactorPanel.mount();
			return;
		}
		// 复用：host 刚被 contentEl.empty() 脱离文档，重新挂回去（内部 DOM 保留 → 状态不丢）
		contentEl.appendChild(host);
	}

	// ── 预览态（自动分流 / 归档选中，统一先预览再执行）─────────

	private startAutoArchive(): void {
		const files = this.currentVisible
			.filter((i) => this.currentSuggests.has(i.file.path))
			.map((i) => i.file);
		this.openPreview(files, "当前没有笔记被分类规则命中，无可分流项。");
	}

	private startPreviewForSelected(): void {
		const files: TFile[] = [];
		for (const p of this.selected) {
			const f = this.app.vault.getAbstractFileByPath(p);
			if (f instanceof TFile) files.push(f);
		}
		this.openPreview(files, "选中的笔记没有被规则命中，暂无可归档项。");
	}

	/** 算计划 → 进预览态。执行与否由用户在预览里决定。 */
	private openPreview(files: TFile[], emptyMsg: string): void {
		if (files.length === 0) {
			new Notice(emptyMsg, NOTICE_NORMAL);
			return;
		}
		const suggests = suggestForFiles(
			this.app,
			files,
			this.rules(),
			this.plugin.settings.excludedTags ?? [],
			this.index(),
		);
		this.plan = files
			.filter((f) => suggests.has(f.path))
			.map((f) => ({
				file: f,
				to: suggests.get(f.path)!.to,
				ruleName: suggests.get(f.path)!.ruleName,
			}));
		if (this.plan.length === 0) {
			new Notice(emptyMsg, NOTICE_NORMAL);
			return;
		}
		this.mode = "preview";
		this.render();
	}

	private renderPreview(contentEl: HTMLElement): void {
		const head = contentEl.createDiv({ cls: "vc-capture-preview-head" });
		head.createDiv({
			cls: "vc-capture-title",
			text: `自动分流预览 · ${this.plan.length} 篇`,
		});
		this.mkBtn(head, `执行（${this.plan.length} 篇）`, () => void this.executePreview(), true, false);
		this.mkBtn(head, "取消", () => {
			this.mode = "list";
			this.plan = [];
			this.render();
		}, false, false);

		contentEl.createDiv({
			cls: "vc-capture-hint",
			text: "下面是按分类规则算出的落点。点任一行可在新标签打开原文核对；确认无误再执行。只移动、不改正文、不覆盖同名文件，执行后可整批撤销。",
		});

		const listEl = contentEl.createDiv({ cls: "vc-capture-list" });
		for (const p of this.plan) {
			const row = listEl.createDiv({ cls: "vc-capture-preview-row" });
			row.setAttribute("role", "button");
			row.setAttribute("tabindex", "0");
			row.setAttribute("aria-label", `打开 ${p.file.basename}`);
			row.createSpan({ cls: "vc-capture-preview-from", text: p.file.path });
			row.createSpan({ cls: "vc-capture-preview-arrow", text: "→" });
			row.createSpan({ cls: "vc-capture-preview-to", text: p.to });
			row.createSpan({ cls: "vc-capture-preview-rule", text: p.ruleName });
			row.addEventListener("click", () => void this.openFile(p.file));
			row.addEventListener("keydown", (e) => {
				if ((e.target as HTMLElement) !== row) return;
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					void this.openFile(p.file);
				}
			});
		}
		this.enableArrowNav(listEl);
	}

	private async executePreview(): Promise<void> {
		const files = this.plan.map((p) => p.file);
		if (files.length === 0) return;
		const ok = await confirmAction(
			this.app,
			`将把这 ${files.length} 篇笔记移动到各自的建议目标文件夹。\n\n`
				+ "只移动、不修改正文、不覆盖同名文件；执行后可在「操作审计日志」里整批撤销。",
			{ title: "确认执行自动分流", confirmText: `移动 ${files.length} 篇` },
		);
		if (!ok) return;

		const ao = (this.plugin.settings as { autoOrganize?: { maxMoves?: number } }).autoOrganize;
		const res = await archiveFiles(
			this.app,
			files,
			{
				rules: this.rules(),
				excludedTags: this.plugin.settings.excludedTags ?? [],
				maxMoves: ao?.maxMoves ?? 200,
			},
			this.index(),
		);
		new Notice(
			res.ok ? `自动分流完成：${res.detail}` : `自动分流未完成：${res.detail}`,
			res.ok ? NOTICE_NORMAL : NOTICE_IMPORTANT,
		);
		this.selected.clear();
		this.plan = [];
		this.mode = "list";
		this.idx = null;
		this.render();
	}

	// ── 单条操作 ────────────────────────────────────────────

	/**
	 * 「处理」：把笔记挪进中转站（视图下半段「已处理」）。
	 * 给了建议目标时落到 `中转站/<目标路径>/`，这样已处理段按中转站下的一级目录
	 * 分组就能看出「发往 A 的几篇 / 发往 B 的几篇」，不会丢掉去向信息。
	 */
	private async handle(it: CaptureItem, sub?: string): Promise<void> {
		const cfg = this.cfg();
		const res = await moveIntoWaystation(
			this.app,
			it.file,
			normCaptureRoot(cfg.root),
			cfg.waystation,
			sub,
		);
		new Notice(
			res.ok ? `已处理（挪进中转站）：${res.detail}` : `处理失败：${res.detail}`,
			res.ok ? NOTICE_NORMAL : NOTICE_IMPORTANT,
		);
		this.refresh();
	}

	/** 已处理段：「送到目标」—— 真正移出收件箱，移动到规则建议的文件夹。 */
	private async sendToTarget(it: CaptureItem, sug: CaptureSuggestion): Promise<void> {
		const res = await moveToFolder(this.app, it.file, sug.to);
		new Notice(
			res.ok ? `已送到目标：${res.detail}` : `移动失败：${res.detail}`,
			res.ok ? NOTICE_NORMAL : NOTICE_IMPORTANT,
		);
		this.refresh();
	}

	/** 已处理段：「放回」—— 挪回收件箱年份目录，重新进入「未处理」。 */
	private async backToPending(it: CaptureItem): Promise<void> {
		const res = await moveBackToInbox(this.app, it.file, normCaptureRoot(this.cfg().root));
		new Notice(
			res.ok ? `已放回待分流：${res.detail}` : `放回失败：${res.detail}`,
			res.ok ? NOTICE_NORMAL : NOTICE_IMPORTANT,
		);
		this.refresh();
	}

	/** 「我自己分类」：弹出选文件夹的小窗（纯输入，不打开笔记）。 */
	private promptMoveTo(it: CaptureItem): void {
		new MoveToFolderModal(this.app, `把《${it.file.basename}》最终放到：`, (folder) => {
			void this.handle(it, folder);
		}).open();
	}

	private async toggleDismissed(path: string): Promise<void> {
		const cfg = this.cfg();
		const i = cfg.dismissed.indexOf(path);
		if (i >= 0) cfg.dismissed.splice(i, 1);
		else cfg.dismissed.push(path);
		await this.plugin.saveSettings();
		this.render();
	}

	private async ignoreSelected(): Promise<void> {
		const cfg = this.cfg();
		let n = 0;
		for (const p of this.selected) {
			if (cfg.dismissed.includes(p)) continue;
			cfg.dismissed.push(p);
			n++;
		}
		await this.plugin.saveSettings();
		new Notice(n > 0 ? `已忽略 ${n} 篇（可在「已忽略」里恢复）` : "选中的笔记都已在忽略列表里", NOTICE_NORMAL);
		this.selected.clear();
		this.render();
	}

	// ── 空目录治理（回应用户「旧年份文件夹失去意义」）──────────────

	/** 适配器类型宽泛，各家 Obsidian 版本 typings 略有差异，这里集中收口。 */
	private adapter() {
		return this.app.vault.adapter as unknown as {
			list: (p: string) => Promise<{ files: string[]; folders: string[] }>;
			rmdir: (p: string, recursive: boolean) => Promise<void>;
		};
	}

	/** 列出收件箱下**一级**子目录中确实为空的那些（不含任何文件也不含子目录）。 */
	private async listEmptySubfolders(root: string): Promise<string[]> {
		const adapter = this.adapter();
		const top = await adapter.list(root).catch(() => null);
		if (!top) return [];
		const out: string[] = [];
		for (const f of top.folders ?? []) {
			const sub = await adapter.list(f).catch(() => null);
			if (!sub) continue;
			if ((sub.files ?? []).length === 0 && (sub.folders ?? []).length === 0) {
				out.push(f);
			}
		}
		return out;
	}

	private async cleanEmptyFolders(): Promise<void> {
		const root = normCaptureRoot(this.cfg().root);
		const empty = await this.listEmptySubfolders(root);
		if (empty.length === 0) {
			new Notice("收件箱里没有空的子目录", NOTICE_NORMAL);
			return;
		}
		const ok = await confirmAction(
			this.app,
			`将删除 ${empty.length} 个空目录：\n${empty.join("\n")}\n\n`
				+ "只有不含任何文件与子目录的空目录才会出现在这个列表里，且不递归往上删。",
			{ title: "清理收件箱空目录", confirmText: `删除 ${empty.length} 个` },
		);
		if (!ok) return;
		let n = 0;
		for (const d of empty) {
			// 二次校验：删除前重新确认它仍然为空（防并发写入导致误删）
			if (!(await this.listEmptySubfolders(root)).includes(d)) continue;
			try {
				await this.adapter().rmdir(d, false);
				n++;
			} catch (e) {
			  /* 单个失败不影响其余 */
			  swallow('views/capture-inbox-view:silent', e)
			}
		}
		new Notice(`已清理 ${n} 个空目录`, NOTICE_NORMAL);
		this.refresh();
	}

	// ── 键盘可达与焦点 ──────────────────────────────────────

	private openFile(file: TFile): Promise<void> {
		// getLeaf(false)：在新 leaf 打开，收件箱视图保持常驻
		return this.app.workspace.getLeaf(false).openFile(file).then(() => undefined);
	}

	/** 长列表 ↑↓ 导航：动态扫当前可见的 role=button 行。 */
	private enableArrowNav(container: HTMLElement): void {
		container.addEventListener("keydown", (e) => {
			if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
			const rows = Array.from(
				container.querySelectorAll<HTMLElement>('[role="button"][tabindex]'),
			);
			const i = rows.indexOf(document.activeElement as HTMLElement);
			if (i < 0) return;
			e.preventDefault();
			rows[i + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
		});
	}

	/** 重绘后还原搜索框焦点与光标（否则每输入一个字就失焦）。 */
	private restoreSearchFocus(): void {
		if (!this.refocusSearch || !this.searchInput) return;
		this.refocusSearch = false;
		const el = this.searchInput;
		el.focus();
		try {
			el.setSelectionRange(el.value.length, el.value.length);
		} catch (e) {
		  /* 某些输入类型不支持 setSelectionRange */
		  swallow('views/capture-inbox-view:silent', e)
		}
	}
}
