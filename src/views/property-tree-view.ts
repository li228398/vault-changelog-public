// 属性浏览器（Property Explorer）· 左侧栏**只读**视图（P1）。
//
// 形态：属性 → 值 → 文件 三级树（默认折叠，展开时惰性构建子节点，避免高基数属性拖垮侧栏）。
// 顶部两张「数据卡片」兼筛选：总属性数 / 笔记为 0 的属性（孤儿属性）。
//
// 口径（设计文档 §17.2，用户明确）：
//   · 总属性数 = 实际使用（≥1 篇） ∪ Obsidian 登记表 `.obsidian/types.json`。
//   · 「0 笔记属性」= 孤儿属性：登记表里有、但当前 0 篇在使用。
//   · 只读 `types.json`，**绝不写回**（不与原生属性面板打架）。
//
// 铁律：本视图纯只读，不写任何文件；空态一律走 `ui/empty-state.ts` 的 `buildEmptyState`。

import { ItemView, WorkspaceLeaf, TFile, TFolder, Menu, Notice, setIcon } from "obsidian";
import type VaultChangelog from "../main";
import { buildEmptyState } from "../ui/empty-state";
import { inline } from "../ui/dom";
import { fmtCount } from "../ui/components";
import { logError } from "../ui/error-log-panel";
import { MANAGED_FIELDS } from "../commands/bulk-props";
import {
	buildPropertyIndex,
	mergeRegistry,
	buildValueTree,
	type NoteFm,
	type PropKind,
	type PropUsage,
	type PropValue,
	type PropertyUniverse,
	type ValueNode,
} from "../core/property-index";
import { flagAnomalousProps } from "../core/prop-clean";
import { openBulkPropsFor } from "../ui/bulk-props-modal";
import { renderFolderScope } from "../ui/folder-scope";
import { promptText, runBulkAction } from "../ui/prop-bulk-actions";
import { PropertyIgnoreModal } from "../ui/property-ignore-modal";
import { TAG_TREE_VIEW_TYPE } from "./tag-tree-view";
import { buildHeaderCard } from "../ui/header-card";
import { expandCollapseButtons } from "../ui/expand-collapse";
import { isHeadCollapsed, setHeadCollapsed } from "../ui/head-collapse";
import type { MoreMenuItem } from "../ui/more-menu";

export const PROPERTY_TREE_VIEW_TYPE = "vault-changelog-property-tree";

type SortMode = "count" | "name";
type CardFilter = "all" | "orphan";
type TreeMode = "byProperty" | "byFolder";

/** 文件夹模式：单文件夹聚合（含/不含子级由 `folderIncludeSub` 决定）。 */
interface FolderAgg {
	path: string;
	name: string;
	total: number;
	props: Map<string, number>;
}
interface FolderNode {
	path: string;
	name: string;
	children: FolderNode[];
}

const EMPTY_PROPS: ReadonlySet<string> = new Set();

/**
 * 把 `text` 里命中 `q` 的片段包成 `<mark>`（BH-39 命中项定位）。
 * 用原生 TextNode 而不是 Obsidian 的 appendText，避免测试桩缺该扩展。
 */
function appendHighlighted(parent: HTMLElement, text: string, q: string): void {
	if (!q) {
		parent.appendChild(document.createTextNode(text));
		return;
	}
	const lower = text.toLowerCase();
	let i = 0;
	for (;;) {
		const at = lower.indexOf(q, i);
		if (at < 0) {
			if (i < text.length) parent.appendChild(document.createTextNode(text.slice(i)));
			return;
		}
		if (at > i) parent.appendChild(document.createTextNode(text.slice(i, at)));
		const mark = document.createElement("mark");
		mark.className = "vc-pt-hit";
		mark.textContent = text.slice(at, at + q.length);
		parent.appendChild(mark);
		i = at + q.length;
	}
}

const KIND_LABEL: Record<PropKind, string> = {
	number: "数字",
	date: "日期",
	datetime: "日期时间",
	boolean: "布尔",
	link: "链接",
	list: "列表",
	text: "文本",
};


export class PropertyTreeView extends ItemView {
	private plugin: VaultChangelog;
	private rootEl: HTMLElement | null = null;
	private bodyEl: HTMLElement | null = null;

	/** 折叠集合：`p:<key>` / `v:<key>\u0000<canon>`。 */
	private collapsed = new Set<string>();
	private filterText = "";
	private sortMode: SortMode = "count";
	private onlySuspect = false;
	private cardFilter: CardFilter = "all";

	/** 视图模式：按属性（默认）/ 按文件夹（P3）。 */
	private mode: TreeMode = "byProperty";
	/** 文件夹指纹是否含子文件夹。 */
	private folderIncludeSub = true;
	/** 文件夹树折叠集合（key = 文件夹路径）。 */
	private folderCollapsed = new Set<string>();
	/** 文件夹索引（懒构建，数据变化时置空）。 */
	private folderIndex: { tree: FolderNode[]; flat: Map<string, FolderAgg> } | null = null;
	/** 「范围」折叠区是否展开（重渲染后保持）。 */
	private scopeOpen = false;
	/** 分组分节（P1 打磨）：展开的分节集合（缺省 = 折叠；受管字段默认折叠）。 */
	private expandedSections = new Set<string>();
	/** tags 行是否按「/」分层折叠（P6）。 */
	private tagHierarchy = true;
	/**
	 * 当前定位行（`p:属性` / `v:属性\0节点` / `f:路径`）。BH-39：点过的行要留高亮，
	 * 否则展开一堆属性后完全不知道刚才点的是哪一条。
	 */
	private currentKey: string | null = null;
	/** 本次渲染的「值命中」统计（属性 → 命中的值个数），搜索时才有内容。 */
	private valueHits = new Map<string, number>();

	private renderTimer: number | null = null;
	private closed = false;
	private busy = false;
	private pending = false;

	private registeredProps: string[] = [];
	/** 本次渲染的数据快照（卡片/工具条/正文共用）。 */
	private universe: PropertyUniverse | null = null;
	/** 可疑属性 → 原因文案。 */
	private suspectReasons = new Map<string, string>();

	constructor(leaf: WorkspaceLeaf, plugin: VaultChangelog) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return PROPERTY_TREE_VIEW_TYPE;
	}
	getDisplayText(): string {
		return "属性浏览器";
	}
	getIcon(): string {
		return "table-properties";
	}

	async onOpen(): Promise<void> {
		this.closed = false;
		const container = this.containerEl.children[1] as HTMLElement;
		container.empty();
		this.rootEl = container.createDiv({ cls: "vc-pt-root" });

		// 增量更新三类失效面（设计 C8）：内容变动 / 删除 / 重命名（重命名不触发 changed，易漏）
		this.registerEvent(this.app.metadataCache.on("changed", () => this.schedule()));
		this.registerEvent(this.app.vault.on("delete", () => this.schedule()));
		this.registerEvent(this.app.vault.on("rename", () => this.schedule()));

		await this.loadRegistry();
		this.render();
	}

	async onClose(): Promise<void> {
		this.closed = true;
		if (this.renderTimer !== null) {
			window.clearTimeout(this.renderTimer);
			this.renderTimer = null;
		}
		this.rootEl = null;
		this.bodyEl = null;
	}

	// ── 数据 ──

	private schedule(): void {
		if (this.closed) return;
		if (this.renderTimer !== null) window.clearTimeout(this.renderTimer);
		// 合并防抖：一次全库操作会触发几百次 changed（设计 C11）
		this.renderTimer = window.setTimeout(() => {
			this.renderTimer = null;
			void this.refresh();
		}, 400);
	}

	/** 重读登记表 + 重渲染（登记表可能被原生属性面板改写）。 */
	private async refresh(): Promise<void> {
		this.folderIndex = null;
		await this.loadRegistry();
		this.render();
	}

	private async loadRegistry(): Promise<void> {
		try {
			const dir = this.app.vault.configDir || ".obsidian";
			const path = `${dir}/types.json`;
			if (!(await this.app.vault.adapter.exists(path))) {
				this.registeredProps = [];
				return;
			}
			const raw = await this.app.vault.adapter.read(path);
			const obj = JSON.parse(raw) as Record<string, unknown>;
			this.registeredProps = obj ? Object.keys(obj) : [];
		} catch {
			this.registeredProps = []; // 读不到就退化为「仅统计实际使用集合」
		}
	}

	/** 属性浏览器范围（含 / 排除文件夹）；老 data.json 兜底。 */
	private get treeScope(): { includeFolders: string[]; excludeFolders: string[] } {
		const s = this.plugin.settings;
		if (!s.propertyTreeScope) s.propertyTreeScope = { includeFolders: [], excludeFolders: [] };
		return s.propertyTreeScope;
	}

	/** 路径是否落在当前范围内（含 / 排除文件夹，均含子路径）。 */
	private inScope(path: string): boolean {
		const { includeFolders: inc, excludeFolders: exc } = this.treeScope;
		const under = (base: string) => path === base || path.startsWith(base + "/");
		if ((exc ?? []).some(under)) return false;
		const incArr = inc ?? [];
		if (incArr.length && !incArr.some(under)) return false;
		return true;
	}

	private buildUniverse(): PropertyUniverse {
		const notes: NoteFm[] = this.app.vault
			.getMarkdownFiles()
			.filter((f) => this.inScope(f.path))
			.map((f) => ({
				path: f.path,
				frontmatter: this.app.metadataCache.getFileCache(f)?.frontmatter as
					| Record<string, unknown>
					| undefined,
			}));
		const index = buildPropertyIndex(notes, { managedFields: MANAGED_FIELDS });
		const flagged = flagAnomalousProps(
			Array.from(index.values()).map((u) => ({ name: u.key, count: u.files.length })),
		);
		this.suspectReasons = new Map(flagged.map((f) => [f.name, f.reasons.join(" · ")]));
		return mergeRegistry(index, this.registeredProps);
	}

	// ── 渲染 ──

	private render(): void {
		if (this.closed || !this.rootEl) return;
		if (this.busy) {
			this.pending = true;
			return;
		}
		this.busy = true;
		try {
			this.doRender();
		} catch (e) {
			logError("property-tree", e instanceof Error ? e.message : String(e));
		} finally {
			this.busy = false;
			if (this.pending) {
				this.pending = false;
				this.render();
			}
		}
	}

	private doRender(): void {
		const root = this.rootEl!;
		root.empty();
		this.universe = this.buildUniverse();

		// 2026-11-02 头部卡片化：原来「两张统计卡 + 工具栏一行 + 范围折叠 + 图例」四段平铺，
		// 顶部十几行控件却没有一个标题。现在统一成一张头部卡：
		//   卡头 = 标题 + 数字摘要 + 「全部 / 孤儿」两个筛选入口（**收起后仍然可点**，这正是用户的要求：
		//          统计卡本身是筛选入口，不能因为收起就丢掉能力）+ 收起 + ⋯；
		//   卡体 = 模式分段 + 搜索 + 展开全部 + 范围 + 图例。
		this.renderHeadCard(root);
		this.bodyEl = root.createDiv({ cls: "vc-pt-body" });
		this.renderBody();
	}

	/** 头部卡（含原来两张统计卡的筛选能力，以及工具栏 / 范围 / 图例）。 */
	private renderHeadCard(root: HTMLElement): void {
		const u = this.universe!;
		const toggleCardFilter = (f: CardFilter): void => {
			this.cardFilter = this.cardFilter === f ? "all" : f;
			this.render();
		};
		const holder = document.createElement("div");
		const card = buildHeaderCard(holder, {
			cls: "vc-pt-headcard",
			icon: "list-tree",
			title: "属性浏览器",
			// 2026-11-25 用户确认：统计移出头部（窄栏会把「N 属性 · N 孤儿」压到 29px 不可读），
			// 头部只留标题 + ☰ + ⋯；数字改放卡片体第一行，展开即可读全。
			buttons: [
				{
					label: "全部",
					title: "只看全部属性（再点一次回到不过滤）",
					on: this.cardFilter === "all",
					onClick: () => toggleCardFilter("all"),
				},
				{
					label: "孤儿",
					title: "只看孤儿属性：登记表里有、当前 0 篇笔记使用（再点一次取消）",
					on: this.cardFilter === "orphan",
					onClick: () => toggleCardFilter("orphan"),
				},
				// 2026-12-03：卡头放两颗**固定语义**的图标（展开 / 折叠），不再一颗变脸 ——
				// 一颗按钮两种语义就是"点展开也能折叠"的来源。没意义的那颗置灰。
				...expandCollapseButtons({
					canExpand: this.isAllFolded(),
					canCollapse: true,
					expandTitle:
						this.mode === "byFolder"
							? "展开全部文件夹"
							: "展开全部属性（只展到值级，不展开文件，避免高基数撑爆侧栏）",
					collapseTitle: this.mode === "byFolder" ? "折叠全部文件夹" : "折叠全部属性",
					onExpand: () => this.expandCollapseAll(true),
					onCollapse: () => this.expandCollapseAll(false),
				}),
			],
			more: this.headMoreItems(),
			collapsed: isHeadCollapsed(this.plugin, "propertyTree"),
			onToggleCollapsed: (c) => setHeadCollapsed(this.plugin, "propertyTree", c),
			bodyCls: "vc-pt-headbody",
			buildBody: (b) => {
				const stat = b.createDiv({ cls: "vc-pt-statline" });
				stat.setText(`${fmtCount(u.allKeys.length)} 属性 · ${u.orphans.length} 孤儿`);
				stat.title = "属性数 = 当前范围内出现过的字段 ∪ 登记表；孤儿 = 登记表里有、0 篇在用";
				this.renderToolbar(b);
				this.renderScope(b);
				this.renderLegend(b);
			},
		});
		root.appendChild(card.el);
	}

	/**
	 * 卡头「⋯」：原来工具栏的 sliders 菜单搬过来。
	 * 唯一差别是左栏常驻的「展开 / 折叠全部」仍留在卡体（高频，不进菜单 —— 上一轮收进去后被当成"没有这功能"）。
	 */
	private headMoreItems(): MoreMenuItem[] {
		const byProp = this.mode === "byProperty";
		const items: MoreMenuItem[] = [
			{
				label: this.sortMode === "count" ? "排序：按数量（点一下切名称）" : "排序：按名称（点一下切数量）",
				icon: "arrow-up-down",
				group: "排序",
				checked: this.sortMode === "count",
				onClick: () => {
					this.sortMode = this.sortMode === "count" ? "name" : "count";
					this.render();
				},
			},
			{
				label: "只看可疑",
				icon: "alert-circle",
				group: "筛选",
				checked: this.onlySuspect,
				onClick: () => {
					this.onlySuspect = !this.onlySuspect;
					this.render();
				},
			},
		];
		if (byProp) {
			items.push({
				label: "标签分层",
				icon: "list-tree",
				group: "筛选",
				checked: this.tagHierarchy,
				onClick: () => {
					this.tagHierarchy = !this.tagHierarchy;
					this.render();
				},
			});
		} else {
			items.push({
				label: "文件夹含子级",
				icon: "folder-tree",
				group: "筛选",
				checked: this.folderIncludeSub,
				onClick: () => {
					this.folderIncludeSub = !this.folderIncludeSub;
					this.folderIndex = null;
					this.render();
				},
			});
		}
		const dateHidden = this.isKindIgnored("date") && this.isKindIgnored("datetime");
		items.push(
			{
				label: dateHidden ? "显示日期属性" : "隐藏日期属性",
				icon: "calendar",
				group: "显示",
				checked: dateHidden,
				onClick: () => {
					void this.toggleDateKinds(!dateHidden).then(() => this.render());
				},
			},
			{ label: "忽略属性…", icon: "eye-off", group: "显示", onClick: () => this.openIgnoreModal() },
			{ label: "刷新", icon: "refresh-cw", group: "数据", onClick: () => void this.refresh() },
		);
		return items;
	}

	/** 「范围」折叠区：含 / 排除文件夹 chip（复用 folder-scope 的现成交互，P3 尾巴）。 */
	private renderScope(root: HTMLElement): void {
		const s = this.treeScope;
		const details = root.createEl("details", { cls: "vc-pt-scope" });
		details.open = this.scopeOpen;
		const inc = s.includeFolders?.length ?? 0;
		const exc = s.excludeFolders?.length ?? 0;
		const sum = details.createEl("summary", { cls: "vc-pt-scope-sum" });
		sum.setText(
			`范围：${inc ? `只统计 ${inc} 个文件夹` : "全库"}${exc ? ` · 排除 ${exc} 个` : ""}　（点开调整）`,
		);
		details.addEventListener("toggle", () => {
			this.scopeOpen = details.open;
		});
		const inner = details.createDiv({ cls: "vc-pt-scope-body" });
		renderFolderScope(inner, this.app, s, {
			includeName: "只统计这些文件夹",
			includeDesc: "留空 = 不限（全库）。点选加入，均含子文件夹。",
			excludeName: "排除这些文件夹",
			excludeDesc: "常见：_模板 / 附件 / 素材。其下笔记不计入属性统计与批量动作。",
			includeEmpty: "不限（全库）",
			excludeEmpty: "不排除",
			onChange: () => {
				void this.plugin.saveSettings();
				this.folderIndex = null;
				this.render();
			},
		});
	}

	private renderToolbar(root: HTMLElement): void {
		const bar = root.createDiv({ cls: "vc-pt-toolbar" });

		// 模式分段控件：[按属性] [按文件夹]
		const seg = bar.createDiv({ cls: "vc-pt-seg" });
		const mkSeg = (label: string, m: TreeMode) => {
			const b = seg.createEl("button", {
				cls: "vc-pt-seg-btn" + (this.mode === m ? " is-active" : ""),
				text: label,
			});
			b.addEventListener("click", () => {
				if (this.mode !== m) {
					this.mode = m;
					this.render();
				}
			});
		};
		mkSeg("按属性", "byProperty");
		mkSeg("按文件夹", "byFolder");

		const search = bar.createEl("input", { cls: "vc-pt-search" });
		search.type = "search";
		// 文案写清「属性名或值」：以前只匹配属性名，用户搜值名一无所获还以为没这功能
		search.placeholder = this.mode === "byFolder"
			? "搜索文件夹 / 属性…"
			: "搜索属性名或值…";
		search.value = this.filterText;
		search.addEventListener("input", () => {
			this.filterText = search.value;
			this.renderBodyOnly();
		});
		// 一键清空：搜索框右侧的 ×（只在有输入时出现）
		if (this.filterText.trim()) {
			const clear = bar.createEl("button", { cls: "vc-pt-clear", text: "×" });
			clear.title = "清空搜索";
			clear.setAttribute("aria-label", "清空搜索");
			clear.addEventListener("click", () => {
				this.filterText = "";
				search.value = "";
				clear.remove();
				this.renderBodyOnly();
			});
		}

		// 全局展开 / 折叠已上移到**卡头**（2026-12-03）：卡体会随「收起」消失，而这是高频操作；
		// 卡头那颗图标按钮收起后仍然点得到，和「全部 / 孤儿」筛选同处一级。卡体不再重复放一颗。

		// 低频操作（排序 / 只看可疑 / 标签分层·含子级 / 忽略 / 刷新）已移到**卡头**的 ⋯，
		// 卡体里不再放第二颗「更多」——同一件事不留两个入口（2026-11-02）。
	}

	/** 当前是否「已经收起过」——决定卡头那颗按钮是「展开」还是「折叠」（口径与原卡体按钮一致）。 */
	private isAllFolded(): boolean {
		return this.mode === "byFolder" ? this.folderCollapsed.size > 0 : this.collapsed.size > 0;
	}

	/** 展开 / 折叠全部（按属性模式只展到值级，不展开文件 —— 避免高基数属性撑爆侧栏）。 */
	private expandCollapseAll(expand: boolean): void {
		if (this.mode === "byFolder") {
			if (expand) this.folderCollapsed.clear();
			else {
				const idx = this.folderIndex ?? this.buildFolderIndex();
				for (const n of idx.tree) this.collectFolderPaths(n, this.folderCollapsed);
			}
		} else {
			if (expand) this.collapsed.clear();
			else for (const key of this.universe?.allKeys ?? []) this.collapsed.add("p:" + key);
		}
		this.render();
	}

	private renderLegend(root: HTMLElement): void {
		const bar = root.createDiv({ cls: "vc-pt-legend" });
		const item = (text: string, tip: string) => {
			const s = bar.createSpan({ text });
			s.title = tip;
		};
		item("文件数 · 值基数 · 类型", "该属性被多少篇笔记使用 · 有多少个不同的值 · 值的类型");
		item("🔒受管", "由插件维护或你明确声明勿动的字段");
		item("⚠可疑", "名字可疑或几乎没人用，可能该清理");
		item("（空值）置底", "属性存在但值为空的文件，固定排在最后");
		item("值归并", "日期属性按「年 ▸ 年月」折叠、数字按区间、文本超 20 个折成「其余 N」—— 值几乎与文件 1:1 时自动收起长列表");
		item("⚠ 一值一篇", "值基数≈文件数：几乎每篇一个不同的值，平铺意义不大（已按类型自动归并）");
	}

	/** 仅重建正文（搜索时用，避免输入框失焦）。 */
	private renderBodyOnly(): void {
		if (!this.bodyEl) return;
		this.renderBody();
	}

	/** 是否正在搜索（搜索时属性/值节点强制展开，否则命中的内容藏在折叠里）。 */
	private get searching(): boolean {
		return this.filterText.trim().length > 0;
	}

	/** 记录并高亮「当前行」：只切 class，不重绘（BH-39 选中反馈）。 */
	private setCurrent(key: string, el: HTMLElement): void {
		this.currentKey = key;
		this.rootEl?.querySelectorAll(".is-current").forEach((n) => n.classList.remove("is-current"));
		el.classList.add("is-current");
	}

	private renderBody(): void {
		const body = this.bodyEl!;
		const u = this.universe!;
		body.empty();

		if (this.mode === "byFolder") {
			this.renderFolderMode(body);
			return;
		}

		const q = this.filterText.trim().toLowerCase();
		// BH-39：搜索同时匹配「属性名」和「值」——用户常常只知道某个值（如某个人名/项目名），
		// 不知道它挂在哪个属性下。先算值命中表，再据此决定哪些属性行留下。
		this.valueHits.clear();
		if (q) {
			for (const usage of u.index.values()) {
				const n = usage.values.filter((v) => v.display.toLowerCase().includes(q)).length;
				if (n > 0) this.valueHits.set(usage.key, n);
			}
		}
		let entries: { key: string; usage: PropUsage | null }[] = [];
		for (const key of u.allKeys) {
			const usage = u.index.get(key) ?? null;
			if (this.cardFilter === "orphan" && usage) continue;
			if (q && !key.toLowerCase().includes(q) && !this.valueHits.has(key)) continue;
			if (this.onlySuspect && !this.suspectReasons.has(key)) continue;
			entries.push({ key, usage });
		}

		const hiddenKeys: string[] = [];
		entries = entries.filter((e) => {
			if (this.isIgnored(e.key, e.usage)) {
				hiddenKeys.push(e.key);
				return false;
			}
			return true;
		});

		const countOf = (e: { usage: PropUsage | null }) => e.usage?.files.length ?? 0;
		if (this.sortMode === "name") {
			entries.sort((a, b) => a.key.localeCompare(b.key));
		} else {
			entries.sort((a, b) => countOf(b) - countOf(a) || a.key.localeCompare(b.key));
		}

		if (entries.length === 0) {
			body.appendChild(
				buildEmptyState({
					icon: "table-properties",
					text: q
						? `没有匹配「${this.filterText.trim()}」的属性。`
						: this.cardFilter === "orphan"
							? "没有孤儿属性 —— 登记表里的属性都还在被使用。"
							: hiddenKeys.length
								? `全部 ${hiddenKeys.length} 个属性已被忽略`
								: "这个库还没有任何属性。",
					sub: hiddenKeys.length
						? "点「忽略属性…」管理，或关闭部分忽略规则。"
						: "在笔记 frontmatter 里加属性后，这里会长出它们的分布。",
					// 零命中时头卡可能已随滚动收起，就地给退路，别让用户回到顶部找「×」
					...(q
						? {
								action: {
									label: "清空搜索",
									onClick: () => {
										this.filterText = "";
										this.render();
									},
								},
							}
						: {}),
				}),
			);
			return;
		}

		// 搜索摘要：明确告诉用户「命中几个属性 / 几个值」，避免只看到一两条以为丢了数据
		if (q) {
			const valueHitTotal = entries.reduce((s, e) => s + (this.valueHits.get(e.key) ?? 0), 0);
			const sum = body.createDiv({ cls: "vc-pt-search-sum" });
			sum.createSpan({
				text: `命中 ${entries.length} 个属性 · ${valueHitTotal} 个值`,
			});
			const clear = sum.createEl("button", { cls: "vc-pt-btn", text: "清空搜索" });
			clear.addEventListener("click", () => {
				this.filterText = "";
				this.render();
			});
		}

		if (hiddenKeys.length > 0) {
			const hint = body.createDiv({ cls: "vc-pt-hidden-hint" });
			hint.createSpan({ text: `已隐藏 ${hiddenKeys.length} 个属性（按类型/名称忽略）` });
			const manage = hint.createEl("button", { cls: "vc-pt-btn", text: "管理" });
			manage.addEventListener("click", () => this.openIgnoreModal());
		}

		// 分组分节（P1 打磨）：常规属性在上；受管字段折叠进「🔒 受管」分节（默认折叠）
		const normal = entries.filter((e) => !e.usage?.isManaged);
		const managed = entries.filter((e) => e.usage?.isManaged);
		for (const e of normal) body.appendChild(this.renderPropRow(e));
		if (managed.length) {
			body.appendChild(this.renderSectionHeader("🔒 受管字段", "sec:managed", managed.length));
			// 搜索时强制展开，否则搜到的受管字段藏在折叠分节里（等于没搜到）
			if (this.expandedSections.has("sec:managed") || this.searching) {
				for (const e of managed) body.appendChild(this.renderPropRow(e));
			}
		}
	}

	/** 可折叠分节头（受管 / 系统等）。 */
	private renderSectionHeader(text: string, key: string, count: number): HTMLElement {
		const wrap = document.createElement("div");
		wrap.className = "vc-pt-section";
		const expanded = this.expandedSections.has(key);
		const head = wrap.createDiv({ cls: "vc-pt-section-head" });
		head.setAttribute("role", "button");
		head.tabIndex = 0;
		const icon = head.createSpan({ cls: "vc-pt-section-icon" });
		setIcon(icon, expanded ? "chevron-down" : "chevron-right");
		head.createSpan({ cls: "vc-pt-section-title", text });
		head.createSpan({ cls: "vc-pt-section-count", text: String(count) });
		const toggle = () => {
			if (this.expandedSections.has(key)) this.expandedSections.delete(key);
			else this.expandedSections.add(key);
			this.renderBodyOnly();
		};
		head.addEventListener("click", toggle);
		head.addEventListener("keydown", (e) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				toggle();
			}
		});
		return wrap;
	}

	private renderPropRow(entry: { key: string; usage: PropUsage | null }): HTMLElement {
		const { key, usage } = entry;
		const box = document.createElement("div");
		box.className = "vc-pt-prop";

		const colKey = "p:" + key;
		// 搜索时强制展开：命中在「值」上的属性，若保持折叠就只看到属性名，命中的内容看不到
		const isCol = this.collapsed.has(colKey) && !this.searching;
		const head = box.createDiv({ cls: "vc-pt-prop-head" });
		head.setAttribute("role", "treeitem");
		head.tabIndex = 0;
		if (this.currentKey === colKey) head.addClass("is-current");

		const iconSpan = head.createSpan({ cls: "vc-pt-icon vc-pt-icon-folder" });
		setIcon(iconSpan, isCol ? "folder" : "folder-open");

		const nameEl = head.createSpan({ cls: "vc-pt-name" });
		appendHighlighted(nameEl, key, this.filterText.trim().toLowerCase());
		const right = head.createDiv({ cls: "vc-pt-head-right" });

		const meta = right.createSpan({ cls: "vc-pt-meta" });
		if (usage) {
			const kinds = Array.from(usage.kinds).map((k) => KIND_LABEL[k]).join("/");
			meta.textContent = `${usage.files.length} 篇 · ${usage.cardinality} 值${kinds ? " · " + kinds : ""}`;
			meta.title = `${usage.files.length} 篇使用 · ${usage.cardinality} 个不同值`;
		} else {
			meta.textContent = "0 篇 · 孤儿";
			meta.title = "登记表里有，但当前没有任何笔记使用";
		}

		// 徽标统一放到右侧（与 meta 同一簇），避免夹在名字和 meta 之间
		if (usage?.isManaged) {
			const b = right.createSpan({ cls: "vc-pt-badge is-managed", text: "🔒受管" });
			b.title = "由插件维护 / 你声明勿动的字段";
		}
		if (usage?.isSystem) {
			const b = right.createSpan({ cls: "vc-pt-badge is-system", text: "系统" });
			b.title = "Obsidian 系统字段（tags / aliases / cssclasses）：打标，不参与一键清理";
		}
		const reasons = this.suspectReasons.get(key);
		if (reasons) {
			const b = right.createSpan({ cls: "vc-pt-badge is-suspect", text: "⚠可疑" });
			b.title = reasons;
		}
		// 「几乎一值一篇」提示：值基数≈文件数，平铺零信息（§5 归并的对症点）
		const onePerFile =
			!!usage && usage.files.length >= 5 && usage.cardinality >= Math.ceil(0.9 * usage.files.length);
		if (onePerFile) {
			const b = right.createSpan({ cls: "vc-pt-badge is-suspect", text: "⚠ 一值一篇" });
			b.title = "值基数≈文件数：几乎每篇一个不同的值，平铺意义不大（已按类型自动归并）";
		}

		// 搜索时：这个属性是靠「值」命中的，标出命中数量
		const hits = this.valueHits.get(key) ?? 0;
		if (hits > 0) {
			const b = right.createSpan({ cls: "vc-pt-badge is-hit", text: `值命中 ${hits}` });
			b.title = `有 ${hits} 个值包含「${this.filterText.trim()}」`;
		}

		// BH-39 批量编辑入口：以前只有右键 / 「⋯」里有，多数人不知道能批量改。
		// 悬停时露出「批量」文字按钮（窄屏 / 无 hover 设备由 CSS 常显）。
		if (usage && usage.files.length > 0) {
			const bulk = head.createEl("button", { cls: "vc-pt-bulk", text: "批量" });
			bulk.title = `对使用「${key}」的 ${usage.files.length} 篇笔记批量添加该属性`;
			bulk.addEventListener("click", (e) => {
				e.stopPropagation();
				this.openBulkFor(key, usage);
			});
		}

		// 行操作菜单（P4）：右键 / 点「⋯」
		const menuBtn = head.createSpan({ cls: "vc-pt-rowmenu" });
		setIcon(menuBtn, "more-horizontal");
		menuBtn.setAttribute("role", "button");
		menuBtn.setAttribute("aria-label", `属性「${key}」操作`);
		menuBtn.tabIndex = 0;
		menuBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			this.openPropMenu(e, key, usage);
		});
		menuBtn.addEventListener("keydown", (e) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				e.stopPropagation();
				this.openPropMenu(e, key, usage);
			}
		});
		head.addEventListener("contextmenu", (e) => {
			e.preventDefault();
			this.openPropMenu(e, key, usage);
		});

		const childWrap = document.createElement("div");
		childWrap.className = "vc-pt-children";
		childWrap.style.display = isCol ? "none" : "";
		if (!isCol) this.fillChildren(childWrap, key, usage);
		const toggle = () => {
			this.setCurrent(colKey, head);
			const nowCol = !this.collapsed.has(colKey);
			if (nowCol) this.collapsed.add(colKey);
			else this.collapsed.delete(colKey);
			if (!nowCol && childWrap.childElementCount === 0) this.fillChildren(childWrap, key, usage);
			childWrap.style.display = nowCol ? "none" : "";
			setIcon(iconSpan, nowCol ? "folder" : "folder-open");
			head.setAttribute("aria-expanded", String(!nowCol));
		};
		head.addEventListener("click", toggle);
		head.addEventListener("keydown", (e) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				toggle();
			}
		});

		box.appendChild(head);
		box.appendChild(childWrap);
		// 展开态提前标注（无障碍）
		head.setAttribute("aria-expanded", String(!isCol));
		return box;
	}

	/** 属性展开内容：值树（P2 归并）+ （置底）空值行。惰性构建。 */
	private fillChildren(wrap: HTMLElement, key: string, usage: PropUsage | null): void {
		if (!usage) {
			const note = wrap.createDiv({ cls: "vc-pt-value-row vc-pt-empty-val" });
			note.textContent = "（孤儿属性：类型表登记过，但当前 0 篇在使用）";
			return;
		}
		this.renderFolderDist(wrap, usage);
		if (usage.values.length === 0 && usage.emptyFiles.length === 0) {
			const none = wrap.createDiv({ cls: "vc-pt-value-row vc-pt-empty-val" });
			none.textContent = "（没有值）";
			return;
		}
		// 值归并：日期→年/月、数字→区间、文本>20→Top N + 其余（§5）；tags 行可按「/」分层（P6）
		const tree = key === "tags" && this.tagHierarchy ? this.buildTagHierarchy(usage) : buildValueTree(usage);
		for (const node of tree) wrap.appendChild(this.renderValueNode(key, node));
		if (usage.emptyFiles.length > 0) {
			// 空值桶固定置底（设计 I7）
			wrap.appendChild(
				this.renderValueNode(key, {
					nodeKey: "\u0000empty",
					display: "（空值）",
					kind: "value",
					count: usage.emptyFiles.length,
					value: { canon: "\u0000empty", display: "（空值）", kind: "text", files: usage.emptyFiles },
				}),
			);
		}
	}

	/** 属性在哪些顶层文件夹里（§8.7）：上下排布的文件夹-计数列表。 */
	private renderFolderDist(wrap: HTMLElement, usage: PropUsage): void {
		const inScopeFiles = usage.files.filter((p) => this.inScope(p));
		if (inScopeFiles.length <= 1) return;
		const byFolder = new Map<string, number>();
		for (const p of inScopeFiles) {
			const top = p.includes("/") ? p.split("/")[0] : "（根）";
			byFolder.set(top, (byFolder.get(top) ?? 0) + 1);
		}
		if (byFolder.size <= 1) return; // 只集中在一个文件夹，没信息量
		const row = wrap.createDiv({ cls: "vc-pt-folderdist" });
		const entries = Array.from(byFolder.entries())
			.sort((a, b) => b[1] - a[1])
			.slice(0, 8);
		for (const [name, n] of entries) {
			const chip = row.createSpan({ cls: "vc-pt-folderdist-chip" });
			chip.createSpan({ cls: "vc-pt-folderdist-name", text: name }).title = name;
			chip.createSpan({ cls: "vc-pt-folderdist-num", text: `${n} 篇` }).title = `${name}：${n} 篇`;
		}
		if (byFolder.size > entries.length) {
			row.createSpan({ cls: "vc-pt-folderdist-more", text: `+${byFolder.size - entries.length}` });
		}
	}

	// ── 忽略属性（按名称 / 按类型）────────────────────────────

	private ignoredNames(): string[] {
		return this.plugin.settings.propertyTreeIgnored ?? [];
	}
	private ignoredKinds(): PropKind[] {
		return this.plugin.settings.propertyTreeIgnoredKinds ?? [];
	}
	private isNameIgnored(key: string): boolean {
		return this.ignoredNames().includes(key);
	}
	private isKindIgnored(kind: PropKind): boolean {
		return this.ignoredKinds().includes(kind);
	}
	private isIgnored(key: string, usage: PropUsage | null): boolean {
		if (this.isNameIgnored(key)) return true;
		if (!usage) return false;
		return Array.from(usage.kinds).some((k) => this.isKindIgnored(k));
	}
	private async ignoreName(key: string): Promise<void> {
		if (this.isNameIgnored(key)) return;
		this.plugin.settings.propertyTreeIgnored.push(key);
		await this.plugin.saveSettings();
		this.render();
	}
	private async unignoreName(key: string): Promise<void> {
		const arr = this.plugin.settings.propertyTreeIgnored;
		const idx = arr.indexOf(key);
		if (idx >= 0) {
			arr.splice(idx, 1);
			await this.plugin.saveSettings();
			this.render();
		}
	}
	private async ignoreKind(kind: PropKind): Promise<void> {
		if (this.isKindIgnored(kind)) return;
		this.plugin.settings.propertyTreeIgnoredKinds.push(kind);
		await this.plugin.saveSettings();
		this.render();
	}
	private async toggleDateKinds(hide: boolean): Promise<void> {
		const kinds = this.plugin.settings.propertyTreeIgnoredKinds;
		const target: PropKind[] = ["date", "datetime"];
		for (const k of target) {
			const idx = kinds.indexOf(k);
			if (hide && idx < 0) kinds.push(k);
			else if (!hide && idx >= 0) kinds.splice(idx, 1);
		}
		await this.plugin.saveSettings();
	}
	private openIgnoreModal(): void {
		new PropertyIgnoreModal(this.app, {
			ignoredNames: this.ignoredNames(),
			ignoredKinds: this.ignoredKinds(),
			onChange: async (names, kinds) => {
				this.plugin.settings.propertyTreeIgnored = names;
				this.plugin.settings.propertyTreeIgnoredKinds = kinds;
				await this.plugin.saveSettings();
				this.render();
			},
		}).open();
	}

	/** tags 行：把每个标签值按「/」折叠成分层值树（P6）。 */
	private buildTagHierarchy(usage: PropUsage): ValueNode[] {
		interface Tmp {
			name: string;
			full: string;
			children: Map<string, Tmp>;
			value?: PropValue;
		}
		const roots = new Map<string, Tmp>();
		for (const v of usage.values) {
			const parts = v.display
				.replace(/^#/, "")
				.split("/")
				.map((s) => s.trim())
				.filter(Boolean);
			if (!parts.length) continue;
			let level = roots;
			let acc = "";
			let node: Tmp | undefined;
			for (const p of parts) {
				acc = acc ? acc + "/" + p : p;
				let n = level.get(p);
				if (!n) {
					n = { name: p, full: acc, children: new Map() };
					level.set(p, n);
				}
				node = n;
				level = n.children;
			}
			if (node) node.value = v;
		}
		const toNodes = (m: Map<string, Tmp>): ValueNode[] => {
			const arr: ValueNode[] = [];
			for (const n of Array.from(m.values()).sort((a, b) => a.name.localeCompare(b.name))) {
				const kids = toNodes(n.children);
				if (kids.length) {
					if (n.value) {
						kids.unshift({
							nodeKey: n.full + "\u0000self",
							display: `（仅 #${n.full}）`,
							kind: "value",
							count: n.value.files.length,
							value: n.value,
						});
					}
					arr.push({
						nodeKey: n.full,
						display: n.name,
						kind: "bucket",
						count: kids.reduce((a, k) => a + k.count, 0),
						children: kids,
					});
				} else if (n.value) {
					arr.push({
						nodeKey: n.full,
						display: n.name,
						kind: "value",
						count: n.value.files.length,
						value: n.value,
					});
				}
			}
			return arr;
		};
		return toNodes(roots);
	}

	/** 递归渲染值树节点：叶子（具体值）点开看文件；桶（年/月/区间/其余）点开看子节点。 */
	private renderValueNode(propKey: string, node: ValueNode): HTMLElement {
		const isLeaf = node.kind === "value";
		const vkey = "v:" + propKey + "\u0000" + node.nodeKey;
		// 搜索时强制展开：值命中却折叠着，等于没搜到
		const isCol = this.collapsed.has(vkey) && !this.searching;

		const row = document.createElement("div");
		row.className = "vc-pt-value-row";
		row.setAttribute("role", "treeitem");
		row.tabIndex = 0;
		if (this.currentKey === vkey) row.addClass("is-current");

		// 桶（年/月/区间/其余）= 文件夹图标（展开/折叠切换）；叶子（具体值）= 花括号图标
		// （此前叶子用 tag 图标，和真正的标签视图撞车，用户会误以为这是标签 —— 改用「值」语义的 braces）
		const isEmpty = node.display === "（空值）";
		const iconSpan = row.createSpan({
			cls: "vc-pt-icon " + (isLeaf ? "vc-pt-icon-value" : "vc-pt-icon-folder"),
		});
		let chev: HTMLElement | null = null;
		if (isLeaf) {
			setIcon(iconSpan, isEmpty ? "ban" : "braces");
			chev = row.createSpan({ cls: "vc-pt-chevron" });
			setIcon(chev, isCol ? "chevron-right" : "chevron-down");
		} else {
			setIcon(iconSpan, isCol ? "folder" : "folder-open");
		}

		const name = row.createSpan({ cls: "vc-pt-name" });
		appendHighlighted(name, node.display, this.filterText.trim().toLowerCase());
		name.title = node.display;
		if (isLeaf) name.classList.add("vc-pt-value-chip");
		else name.classList.add("vc-pt-bucket");

		row.createSpan({ cls: "vc-pt-meta", text: `${node.count} 篇` });

		if (isLeaf && node.value) {
			const val = node.value;
			const vMenuBtn = row.createSpan({ cls: "vc-pt-rowmenu" });
			setIcon(vMenuBtn, "more-horizontal");
			vMenuBtn.setAttribute("role", "button");
			vMenuBtn.setAttribute("aria-label", `值「${node.display}」操作`);
			vMenuBtn.tabIndex = 0;
			vMenuBtn.addEventListener("click", (e) => {
				e.stopPropagation();
				this.openValueMenu(e, propKey, val);
			});
			vMenuBtn.addEventListener("keydown", (e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					e.stopPropagation();
					this.openValueMenu(e, propKey, val);
				}
			});
			row.addEventListener("contextmenu", (e) => {
				e.preventDefault();
				this.openValueMenu(e, propKey, val);
			});
		}

		const childWrap = document.createElement("div");
		childWrap.className = "vc-pt-children";
		childWrap.style.display = isCol ? "none" : "";
		if (!isCol) this.fillValueChildren(childWrap, propKey, node);
		const toggle = () => {
			this.setCurrent(vkey, row);
			const nowCol = !this.collapsed.has(vkey);
			if (nowCol) this.collapsed.add(vkey);
			else this.collapsed.delete(vkey);
			if (!nowCol && childWrap.childElementCount === 0) this.fillValueChildren(childWrap, propKey, node);
			childWrap.style.display = nowCol ? "none" : "";
			if (isLeaf && chev) setIcon(chev, nowCol ? "chevron-right" : "chevron-down");
			else if (!isLeaf) setIcon(iconSpan, nowCol ? "folder" : "folder-open");
			row.setAttribute("aria-expanded", String(!nowCol));
		};
		row.addEventListener("click", toggle);
		row.addEventListener("keydown", (e) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				toggle();
			}
		});
		row.setAttribute("aria-expanded", String(!isCol));

		const box = document.createElement("div");
		box.appendChild(row);
		box.appendChild(childWrap);
		return box;
	}

	/** 展开值节点时填充子节点（叶子→文件，桶→递归）。 */
	private fillValueChildren(wrap: HTMLElement, propKey: string, node: ValueNode): void {
		if (node.kind === "value" && node.value) {
			this.fillFiles(wrap, node.value.files);
		} else if (node.children) {
			for (const c of node.children) wrap.appendChild(this.renderValueNode(propKey, c));
		}
	}

	private fillFiles(wrap: HTMLElement, files: string[]): void {
		for (const path of files) {
			const row = wrap.createDiv({ cls: "vc-pt-file" });
			if (this.currentKey === "f:" + path) row.addClass("is-current");
			const ficon = row.createSpan({ cls: "vc-pt-icon vc-pt-icon-file" });
			setIcon(ficon, "file");
			// 搜索命中的文件名也高亮（用户常常是在找「哪篇」）
			const nameEl = row.createSpan({ cls: "vc-pt-file-name" });
			appendHighlighted(nameEl, path.split("/").pop() ?? path, this.filterText.trim().toLowerCase());
			row.title = path;
			// 键盘可达：上层树行都有 role/tabIndex/Enter，文件行是最后一环，不能断在这里。
			row.setAttribute("role", "button");
			row.tabIndex = 0;
			row.setAttribute("aria-label", `打开 ${path}`);
			const open = (e: Event) => {
				e.stopPropagation();
				// 打开后把这一行标为「当前」：回到侧栏时能看出刚点的是哪篇
				this.setCurrent("f:" + path, row);
				this.openPath(path);
			};
			row.addEventListener("click", open);
			row.addEventListener("keydown", (e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					open(e);
				}
			});
		}
	}

	private openPath(path: string): void {
		const f = this.app.vault.getAbstractFileByPath(path);
		if (f instanceof TFile) {
			void this.app.workspace.getLeaf(false).openFile(f);
		}
	}

	// ── 文件夹模式（P3）──

	/** 路径 → 该笔记拥有的属性集合（用于聚合文件夹指纹）。 */
	private getUsageMap(): Map<string, Set<string>> {
		const m = new Map<string, Set<string>>();
		const u = this.universe!;
		for (const usage of u.index.values()) {
			for (const f of usage.files) {
				let s = m.get(f);
				if (!s) {
					s = new Set();
					m.set(f, s);
				}
				s.add(usage.key);
			}
		}
		return m;
	}

	private buildFolderIndex(): { tree: FolderNode[]; flat: Map<string, FolderAgg> } {
		const includeSub = this.folderIncludeSub;
		const usageMap = this.getUsageMap();
		const agg = new Map<string, FolderAgg>();
		const ensure = (path: string): FolderAgg => {
			let a = agg.get(path);
			if (!a) {
				a = { path, name: path.split("/").pop() ?? path, total: 0, props: new Map() };
				agg.set(path, a);
			}
			return a;
		};
		for (const f of this.app.vault.getMarkdownFiles().filter((x) => this.inScope(x.path))) {
			const dir = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "";
			if (dir === "") continue; // 库根直接文件不进文件夹树
			const props = usageMap.get(f.path) ?? EMPTY_PROPS;
			if (includeSub) {
				const parts = dir.split("/");
				let cur = "";
				for (const p of parts) {
					cur = cur ? cur + "/" + p : p;
					const a = ensure(cur);
					a.total++;
					for (const k of props) a.props.set(k, (a.props.get(k) ?? 0) + 1);
				}
			} else {
				const a = ensure(dir);
				a.total++;
				for (const k of props) a.props.set(k, (a.props.get(k) ?? 0) + 1);
			}
		}
		// 由路径建树
		const nodes = new Map<string, FolderNode>();
		const ensureNode = (path: string): FolderNode => {
			let n = nodes.get(path);
			if (!n) {
				n = { path, name: path.split("/").pop() ?? path, children: [] };
				nodes.set(path, n);
			}
			return n;
		};
		const tree: FolderNode[] = [];
		for (const path of agg.keys()) {
			const n = ensureNode(path);
			const slash = path.lastIndexOf("/");
			if (slash < 0) tree.push(n);
			else ensureNode(path.slice(0, slash)).children.push(n);
		}
		const sortRec = (arr: FolderNode[]) => {
			arr.sort((a, b) =>
				this.sortMode === "count"
					? (agg.get(b.path)!.total - agg.get(a.path)!.total) || a.name.localeCompare(b.name)
					: a.name.localeCompare(b.name),
			);
			arr.forEach((c) => sortRec(c.children));
		};
		sortRec(tree);
		return { tree, flat: agg };
	}

	private collectFolderPaths(node: FolderNode, set: Set<string>): void {
		set.add(node.path);
		for (const c of node.children) this.collectFolderPaths(c, set);
	}

	/** 搜索 + 只看可疑 的文件夹过滤（保留含匹配后代的祖先）。 */
	private filterFolders(nodes: FolderNode[], flat: Map<string, FolderAgg>, q: string): FolderNode[] {
		if (!q && !this.onlySuspect) return nodes;
		const out: FolderNode[] = [];
		for (const n of nodes) {
			const a = flat.get(n.path);
			const selfMatch =
				(!q ||
					n.name.toLowerCase().includes(q) ||
					Array.from(a?.props.keys() ?? []).some((k) => k.toLowerCase().includes(q))) &&
				(!this.onlySuspect || Array.from(a?.props.keys() ?? []).some((k) => this.suspectReasons.has(k)));
			const kids = this.filterFolders(n.children, flat, q);
			if (selfMatch || kids.length) out.push({ ...n, children: kids.length ? kids : n.children });
		}
		return out;
	}

	private renderFolderMode(body: HTMLElement): void {
		const idx = (this.folderIndex ??= this.buildFolderIndex());
		const { tree, flat } = idx;
		const q = this.filterText.trim().toLowerCase();
		const visible = this.filterFolders(tree, flat, q);
		if (visible.length === 0) {
			body.appendChild(
				buildEmptyState({
					icon: "folder",
					text: q ? "没有匹配的文件夹或属性" : "库里没有任何文件夹",
				}),
			);
			return;
		}
		for (const node of visible) body.appendChild(this.renderFolderNode(node, flat));
	}

	private renderFolderNode(node: FolderNode, flat: Map<string, FolderAgg>): HTMLElement {
		const agg = flat.get(node.path)!;
		const box = document.createElement("div");
		box.className = "vc-pt-folder";

		const isCol = this.folderCollapsed.has(node.path);
		const head = box.createDiv({ cls: "vc-pt-folder-head" });
		head.setAttribute("role", "treeitem");
		head.tabIndex = 0;

		const iconSpan = head.createSpan({ cls: "vc-pt-icon vc-pt-icon-folder" });
		setIcon(iconSpan, isCol ? "folder" : "folder-open");
		head.createSpan({ cls: "vc-pt-name", text: node.name });
		const meta = head.createSpan({ cls: "vc-pt-meta" });
		meta.textContent = `${fmtCount(agg.total)} 篇 · 属性 ${agg.props.size}`;
		meta.title = `${agg.total} 篇笔记 · ${agg.props.size} 个不同属性${
			this.folderIncludeSub ? "（含子文件夹）" : "（仅本级）"
		}`;

		const childWrap = document.createElement("div");
		childWrap.className = "vc-pt-children";
		childWrap.style.display = isCol ? "none" : "";
		if (!isCol) this.fillFolderChildren(childWrap, node, flat);
		const toggle = () => {
			const nowCol = !this.folderCollapsed.has(node.path);
			if (nowCol) this.folderCollapsed.add(node.path);
			else this.folderCollapsed.delete(node.path);
			if (!nowCol && childWrap.childElementCount === 0) this.fillFolderChildren(childWrap, node, flat);
			childWrap.style.display = nowCol ? "none" : "";
			setIcon(iconSpan, nowCol ? "folder" : "folder-open");
			head.setAttribute("aria-expanded", String(!nowCol));
		};
		head.addEventListener("click", toggle);
		head.addEventListener("keydown", (e) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				toggle();
			}
		});
		head.setAttribute("aria-expanded", String(!isCol));

		box.appendChild(head);
		box.appendChild(childWrap);
		return box;
	}

	private fillFolderChildren(wrap: HTMLElement, node: FolderNode, flat: Map<string, FolderAgg>): void {
		const agg = flat.get(node.path)!;
		const keys = Array.from(agg.props.keys()).sort((a, b) =>
			this.sortMode === "count"
				? (agg.props.get(b)! - agg.props.get(a)!) || a.localeCompare(b)
				: a.localeCompare(b),
		);
		for (const k of keys) wrap.appendChild(this.renderFingerprintRow(node, k, agg.props.get(k)!, agg.total));
		for (const c of node.children) wrap.appendChild(this.renderFolderNode(c, flat));
	}

	/** 属性指纹行：有值篇数 / 总篇数 + 微条 + ＋/－ 批量按钮。 */
	private renderFingerprintRow(
		node: FolderNode,
		prop: string,
		count: number,
		total: number,
	): HTMLElement {
		const row = document.createElement("div");
		row.className = "vc-pt-fpr";

		const name = row.createSpan({ cls: "vc-pt-fpr-name", text: prop });
		name.title = prop;
		if (this.suspectReasons.has(prop)) {
			const b = row.createSpan({ cls: "vc-pt-badge is-suspect", text: "⚠" });
			b.title = this.suspectReasons.get(prop) ?? "";
		}

		const bar = row.createDiv({ cls: "vc-pt-fpr-bar" });
		const fill = bar.createDiv({ cls: "vc-pt-fpr-fill" });
		fill.style.width = (total > 0 ? Math.round((count / total) * 100) : 0) + "%";

		const num = row.createSpan({ cls: "vc-pt-fpr-num", text: `${count}/${total}` });
		num.title = `${count} 篇有值 / 共 ${total} 篇`;

		const fire = (mode: "add" | "delete") => {
			const folder = this.app.vault.getAbstractFileByPath(node.path);
			if (folder instanceof TFolder) openBulkPropsFor(this.plugin, [folder], mode, prop);
		};
		const addBtn = row.createEl("button", { cls: "vc-pt-fpr-btn", text: "＋" });
		addBtn.title = `批量给「${node.path}」下的笔记加上属性「${prop}」`;
		addBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			fire("add");
		});
		const delBtn = row.createEl("button", { cls: "vc-pt-fpr-btn", text: "－" });
		delBtn.title = `批量从「${node.path}」下的笔记移除属性「${prop}」`;
		delBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			fire("delete");
		});

		return row;
	}

	// ── P4 属性级动作（行菜单） ──

	/** 路径（按范围过滤）→ TFile 列表。 */
	private scopedTFiles(paths: string[]): TFile[] {
		const out: TFile[] = [];
		for (const p of paths) {
			if (!this.inScope(p)) continue;
			const f = this.app.vault.getAbstractFileByPath(p);
			if (f instanceof TFile) out.push(f);
		}
		return out;
	}

	private scopedAllFiles(): TFile[] {
		return this.app.vault.getMarkdownFiles().filter((f) => this.inScope(f.path));
	}

	private isListProp(key: string): boolean {
		return this.universe?.index.get(key)?.kinds.has("list") ?? false;
	}

	private isManagedKey(key: string): boolean {
		return this.universe?.index.get(key)?.isManaged ?? false;
	}

	/** 近似属性名（仅大小写 / 空格 / 下划线差异）。只建议，不自动合并（§8.3）。 */
	private similarProps(key: string): string[] {
		const norm = (s: string) => s.trim().toLowerCase().replace(/[\s_\-]+/g, "");
		const nk = norm(key);
		return (this.universe?.allKeys ?? []).filter((k) => k !== key && norm(k) === nk);
	}

	/** 菜单定位：鼠标事件用鼠标位置，键盘事件用触发元素下方。 */
	private showMenu(menu: Menu, evt: MouseEvent | KeyboardEvent): void {
		const me = evt as MouseEvent;
		if (typeof me.clientX === "number" && (me.clientX || me.clientY)) {
			menu.showAtMouseEvent(me);
		} else {
			const r = (evt.target as HTMLElement)?.getBoundingClientRect?.();
			menu.showAtPosition({ x: r?.left ?? 0, y: r?.bottom ?? 0 });
		}
	}

	/** 属性行「批量」按钮：默认动作 = 批量添加该属性（与 ⋯ 菜单首项一致）。 */
	private openBulkFor(key: string, usage: PropUsage): void {
		const files = this.scopedTFiles(usage.files);
		openBulkPropsFor(this.plugin, files.length ? files : this.scopedAllFiles(), "add", key);
	}

	private openPropMenu(evt: MouseEvent | KeyboardEvent, key: string, usage: PropUsage | null): void {
		const menu = new Menu();
		const isSystem = !!usage?.isSystem;
		const files = usage ? this.scopedTFiles(usage.files) : [];

		menu.addItem((i) => i.setTitle(`属性「${key}」 · ${files.length} 篇`).setIcon("braces").setDisabled(true));

		menu.addItem((i) =>
			i.setTitle("批量添加该属性…").setIcon("plus").onClick(() => {
				openBulkPropsFor(this.plugin, files.length ? files : this.scopedAllFiles(), "add", key);
			}),
		);
		menu.addItem((i) =>
			i
				.setTitle("删除该属性（整属性）…")
				.setIcon("trash")
				.setDisabled(isSystem || files.length === 0)
				.onClick(() => {
					runBulkAction(this.plugin, {
						title: `删除属性「${key}」`,
						detail: `将从 ${files.length} 篇笔记里删除属性「${key}」（整属性）。`,
						warning: usage?.isManaged
							? "该字段由插件维护，删除后插件下次写入会重新创建它。"
							: undefined,
						req: { files, kind: "property", mode: "delete", propName: key },
						onDone: () => void this.refresh(),
					});
				}),
		);
		menu.addItem((i) =>
			i
				.setTitle(`只删「空值」（${usage?.emptyFiles.length ?? 0} 篇）`)
				.setIcon("eraser")
				.setDisabled(isSystem || !usage || usage.emptyFiles.length === 0)
				.onClick(() => {
					const ef = this.scopedTFiles(usage?.emptyFiles ?? []);
					runBulkAction(this.plugin, {
						title: `清理「${key}」的空值`,
						detail: `将从 ${ef.length} 篇「该属性为空」的笔记里删除属性「${key}」。`,
						req: { files: ef, kind: "property", mode: "delete", propName: key },
						onDone: () => void this.refresh(),
					});
				}),
		);
		menu.addItem((i) =>
			i
				.setTitle("重命名该属性…")
				.setIcon("pencil")
				.setDisabled(isSystem || files.length === 0)
				.onClick(() => void this.renameProperty(key, files)),
		);

		const similar = isSystem ? [] : this.similarProps(key);
		if (similar.length) {
			menu.addSeparator();
			menu.addItem((i) => i.setTitle("合并近似属性名（只建议，不自动）").setIcon("shrink").setDisabled(true));
			for (const target of similar) {
				menu.addItem((i) =>
					i.setTitle(`→ 合并到「${target}」`).onClick(() => {
						runBulkAction(this.plugin, {
							title: `合并「${key}」→「${target}」`,
							detail: `将把 ${files.length} 篇笔记里的属性「${key}」重命名为「${target}」。`,
							warning: "名字相近未必同义，请先确认值分布再合并。",
							req: { files, kind: "property", mode: "rename", propName: key, propNewName: target },
							onDone: () => void this.refresh(),
						});
					}),
				);
			}
		}

		// ── 忽略显示（只隐藏，不删文件）────────────────────────
		menu.addSeparator();
		const nameIgnored = this.isNameIgnored(key);
		menu.addItem((i) =>
			i
				.setTitle(nameIgnored ? "显示该属性" : "忽略该属性（仅不显示，不动笔记）")
				.setIcon(nameIgnored ? "eye" : "eye-off")
				.onClick(async () => {
					if (nameIgnored) await this.unignoreName(key);
					else await this.ignoreName(key);
				}),
		);
		if (usage) {
			for (const kind of usage.kinds) {
				menu.addItem((i) =>
					i
						.setTitle(`忽略所有${KIND_LABEL[kind]}属性`)
						.setIcon("filter")
						.onClick(async () => this.ignoreKind(kind)),
				);
			}
		}
		menu.addItem((i) => i.setTitle("管理已忽略属性").setIcon("settings").onClick(() => this.openIgnoreModal()));

		menu.addSeparator();
		menu.addItem((i) =>
			i
				.setTitle("复制属性清单（Markdown）")
				.setIcon("clipboard-copy")
				.onClick(() => void this.copyPropList(key, usage)),
		);
		menu.addItem((i) =>
			i
				.setTitle("导出属性清单（CSV）")
				.setIcon("download")
				.onClick(() => void this.exportPropCsv(key, usage)),
		);

		this.showMenu(menu, evt);
	}

	private async renameProperty(key: string, files: TFile[]): Promise<void> {
		const nn = await promptText(this.plugin, {
			title: `重命名属性「${key}」`,
			label: `把 ${files.length} 篇笔记里的属性「${key}」重命名为：`,
			placeholder: "新属性名",
			initial: key,
			validate: (v) => (v === key ? "新名字与原名相同" : null),
		});
		if (!nn || nn === key) return;
		runBulkAction(this.plugin, {
			title: `重命名「${key}」→「${nn}」`,
			detail: `将把 ${files.length} 篇笔记里的属性「${key}」重命名为「${nn}」（单事务，原子替换）。`,
			warning: this.isManagedKey(key) ? "该字段由插件维护，重命名后插件可能仍按原名写入。" : undefined,
			req: { files, kind: "property", mode: "rename", propName: key, propNewName: nn },
			onDone: () => void this.refresh(),
		});
	}

	private async copyPropList(key: string, usage: PropUsage | null): Promise<void> {
		const lines = ["| 属性 | 值 | 篇数 |", "| --- | --- | --- |"];
		if (usage) {
			for (const v of usage.values) lines.push(`| ${key} | ${v.display} | ${v.files.length} |`);
			if (usage.emptyFiles.length) lines.push(`| ${key} | （空值） | ${usage.emptyFiles.length} |`);
		} else {
			lines.push(`| ${key} | （孤儿：0 篇） | 0 |`);
		}
		try {
			await navigator.clipboard.writeText(lines.join("\n"));
			new Notice(`已复制「${key}」的值清单（${usage?.values.length ?? 0} 个值）。`);
		} catch {
			new Notice("复制失败：剪贴板不可用。");
		}
	}

	/** 导出该属性的值清单为 CSV（写进库根，带 BOM 便于 Excel）。 */
	private async exportPropCsv(key: string, usage: PropUsage | null): Promise<void> {
		const esc = (v: string) => `"${v.replace(/"/g, '""')}"`;
		const rows: string[][] = [["属性", "值", "篇数"]];
		if (usage) {
			for (const v of usage.values) rows.push([key, v.display, String(v.files.length)]);
			if (usage.emptyFiles.length) rows.push([key, "（空值）", String(usage.emptyFiles.length)]);
		} else {
			rows.push([key, "（孤儿：0 篇）", "0"]);
		}
		const csv = "\uFEFF" + rows.map((r) => r.map(esc).join(",")).join("\r\n");
		const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
		const safe = key.replace(/[\\/:*?"<>|]/g, "_");
		let path = `属性清单-${safe}-${stamp}.csv`;
		let n = 1;
		while (this.app.vault.getAbstractFileByPath(path)) path = `属性清单-${safe}-${stamp}(${n++}).csv`;
		try {
			await this.app.vault.create(path, csv);
			new Notice(`已导出：${path}`);
		} catch (e) {
			new Notice(`导出失败：${e instanceof Error ? e.message : String(e)}`);
		}
	}

	// ── P5 值级动作（行菜单） ──

	private openValueMenu(evt: MouseEvent | KeyboardEvent, propKey: string, value: PropValue): void {
		const menu = new Menu();
		const isList = this.isListProp(propKey);
		const isEmptyVal = value.canon === "\u0000empty";
		const files = this.scopedTFiles(value.files);

		menu.addItem((i) =>
			i.setTitle(`值「${value.display}」 · ${files.length} 篇`).setIcon("braces").setDisabled(true),
		);

		const isTags = propKey === "tags";
		if (isTags) {
			// 标签值（P6）：重命名 / 删除（精确·含子孙）/ 仅清正文内联 / 定位标签树
			menu.addItem((i) =>
				i
					.setTitle("重命名该标签…（含子标签）")
					.setIcon("pencil")
					.setDisabled(files.length === 0)
					.onClick(() => void this.renameTagValue(value.display, files)),
			);
			menu.addSeparator();
			menu.addItem((i) =>
				i
					.setTitle("删除该标签（仅精确）")
					.setIcon("trash")
					.setDisabled(files.length === 0)
					.onClick(() => this.runTagDelete(value.display, files, false)),
			);
			menu.addItem((i) =>
				i
					.setTitle("删除该标签及子标签")
					.setIcon("trash-2")
					.setDisabled(files.length === 0)
					.onClick(() => this.runTagDelete(value.display, files, true)),
			);
			menu.addItem((i) =>
				i
					.setTitle("清除正文内联 #标签（保留 frontmatter）")
					.setIcon("eraser")
					.setDisabled(files.length === 0)
					.onClick(() => this.runTagInlineClear(value.display, files)),
			);
			menu.addSeparator();
			menu.addItem((i) =>
				i
					.setTitle("在标签树中定位")
					.setIcon("crosshair")
					.onClick(() => void this.locateTagInTree(value.display)),
			);
		} else if (!isEmptyVal && isList) {
			// 列表型属性：只能安全「移除元素」；不支持整体改值/合并（set 会整表覆盖，毁其它元素）
			menu.addItem((i) =>
				i
					.setTitle("从列表中移除该值")
					.setIcon("trash")
					.setDisabled(files.length === 0)
					.onClick(() => {
						runBulkAction(this.plugin, {
							title: `移除列表元素「${value.display}」`,
							detail: `将从 ${files.length} 篇笔记的属性「${propKey}」列表里移除元素「${value.display}」。`,
							warning: this.isManagedKey(propKey) ? "该字段由插件维护，删除后可能被重新写回。" : undefined,
							req: {
								files,
								kind: "property",
								mode: "delete",
								propName: propKey,
								propMatchValue: value.display,
								listOp: "remove-element",
							},
							onDone: () => void this.refresh(),
						});
					}),
			);
		} else if (!isEmptyVal) {
			// 标量属性：改值 / 合并 / 删除该值
			menu.addItem((i) =>
				i
					.setTitle("改值…")
					.setIcon("pencil")
					.setDisabled(files.length === 0)
					.onClick(() => void this.changeValue(propKey, value.display, files, "set")),
			);
			menu.addItem((i) =>
				i
					.setTitle("合并到另一值…")
					.setIcon("shrink")
					.setDisabled(files.length === 0)
					.onClick(() => void this.changeValue(propKey, value.display, files, "merge")),
			);
			menu.addSeparator();
			menu.addItem((i) =>
				i
					.setTitle("删除该值")
					.setIcon("trash")
					.setDisabled(files.length === 0)
					.onClick(() => {
						runBulkAction(this.plugin, {
							title: `删除值「${value.display}」`,
							detail: `将从 ${files.length} 篇笔记里删除属性「${propKey}」的值「${value.display}」。`,
							warning: this.isManagedKey(propKey) ? "该字段由插件维护，删除后可能被重新写回。" : undefined,
							req: {
								files,
								kind: "property",
								mode: "delete",
								propName: propKey,
								propMatchValue: value.display,
								listOp: "remove-key",
							},
							onDone: () => void this.refresh(),
						});
					}),
			);
		} else {
			menu.addItem((i) =>
				i
					.setTitle("删除这些空值（整属性）")
					.setIcon("eraser")
					.setDisabled(files.length === 0)
					.onClick(() => {
						runBulkAction(this.plugin, {
							title: `清理「${propKey}」空值`,
							detail: `将从 ${files.length} 篇「该属性为空」的笔记里删除属性「${propKey}」。`,
							req: { files, kind: "property", mode: "delete", propName: propKey },
							onDone: () => void this.refresh(),
						});
					}),
			);
		}

		menu.addSeparator();
		menu.addItem((i) =>
			i
				.setTitle("批量处理这些文件…")
				.setIcon("wand")
				.setDisabled(files.length === 0)
				.onClick(() => openBulkPropsFor(this.plugin, files, "add", propKey)),
		);

		this.showMenu(menu, evt);
	}

	private async changeValue(
		propKey: string,
		oldDisplay: string,
		files: TFile[],
		kind: "set" | "merge",
	): Promise<void> {
		const nv = await promptText(this.plugin, {
			title: kind === "merge" ? `合并值「${oldDisplay}」` : `改值「${oldDisplay}」`,
			label:
				kind === "merge"
					? `把 ${files.length} 篇里「${propKey}」的值「${oldDisplay}」合并为：`
					: `把 ${files.length} 篇里「${propKey}」的值「${oldDisplay}」改成：`,
			placeholder: "新值",
			initial: oldDisplay,
			validate: (v) => (v === oldDisplay ? "与旧值相同" : null),
		});
		if (!nv || nv === oldDisplay) return;
		runBulkAction(this.plugin, {
			title: kind === "merge" ? `合并「${oldDisplay}」→「${nv}」` : `改值「${oldDisplay}」→「${nv}」`,
			detail: `将把这 ${files.length} 篇里「${propKey}」的值从「${oldDisplay}」覆盖为「${nv}」。`,
			warning: this.isManagedKey(propKey) ? "该字段由插件维护，改写可能被插件后续写入覆盖。" : undefined,
			req: { files, kind: "property", mode: "set", propName: propKey, propValue: nv },
			onDone: () => void this.refresh(),
		});
	}

	// ── P6 标签动作 ──

	private async renameTagValue(tag: string, files: TFile[]): Promise<void> {
		const nn = await promptText(this.plugin, {
			title: `重命名标签 #${tag}`,
			label: `把 ${files.length} 篇笔记里的 #${tag}（含子标签）重命名为：`,
			placeholder: "新标签名（可用 / 分层）",
			initial: tag,
			validate: (v) => (v === tag ? "与新名相同" : /[\s#]/.test(v) ? "标签名不能含空格或 #" : null),
		});
		if (!nn || nn === tag) return;
		runBulkAction(this.plugin, {
			title: `重命名 #${tag} → #${nn}`,
			detail: `将把 ${files.length} 篇笔记里的 #${tag}（含子标签）重命名为 #${nn}（frontmatter + 正文内联）。`,
			req: { files, kind: "tag", mode: "rename", tag, tagNewName: nn, includeDescendants: true },
			onDone: () => void this.refresh(),
		});
	}

	private runTagDelete(tag: string, files: TFile[], desc: boolean): void {
		runBulkAction(this.plugin, {
			title: `删除标签 #${tag}`,
			detail: `将从 ${files.length} 篇笔记里删除标签 #${tag}${desc ? "（含子标签）" : "（仅精确）"}：frontmatter 与正文内联一起清理。`,
			req: { files, kind: "tag", mode: "delete", tag, includeDescendants: desc },
			onDone: () => void this.refresh(),
		});
	}

	private runTagInlineClear(tag: string, files: TFile[]): void {
		runBulkAction(this.plugin, {
			title: `清除正文内联 #${tag}`,
			detail: `将从 ${files.length} 篇笔记的正文里移除内联 #${tag}（含子标签）；frontmatter 的 tags 保留不动。`,
			req: { files, kind: "tag", mode: "delete", tag, includeDescendants: true, inlineOnly: true },
			onDone: () => void this.refresh(),
		});
	}

	/** 让标签树视图聚焦到该标签（必要时先打开标签树）。 */
	private async locateTagInTree(tag: string): Promise<void> {
		let leaves = this.app.workspace.getLeavesOfType(TAG_TREE_VIEW_TYPE);
		if (!leaves.length) {
			const leaf = this.app.workspace.getLeftLeaf(false);
			if (leaf) {
				await leaf.setViewState({ type: TAG_TREE_VIEW_TYPE, active: true });
				leaves = this.app.workspace.getLeavesOfType(TAG_TREE_VIEW_TYPE);
			}
		}
		const view = leaves[0]?.view as unknown as { revealTag?: (t: string) => void } | undefined;
		if (view?.revealTag) view.revealTag(tag);
		else new Notice(`已尝试打开标签树；请手动搜索 #${tag}`);
	}
}
