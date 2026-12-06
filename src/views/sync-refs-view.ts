// 同步块管理（主标签页）：全库同步块的「全景清单 + 断链扫描」。
//
// 只读消费 BlockRefIndex（core/block-ref.ts），不写笔记；数据汇总在 core/sync-refs-data.ts。
// 2026-10-17 升级：未引用单独分区、点击展开全文、独立跳转按钮、按文件/时间分组、
// 分组折叠、全部展开/折叠、⋯ 菜单新增「复制嵌入」。
import {
	ItemView,
	MarkdownView,
	Menu,
	Notice,
	TFile,
	WorkspaceLeaf,
	debounce,
	setIcon,
} from "obsidian";
import type VaultChangelog from "../main";
import { blockRefText, fallbackLinkpath } from "../core/block-ref";
import {
	buildSyncRefData,
	type SyncRefData,
	type SyncRefItem,
	type SyncRefKind,
	type SyncRefSort,
	type SyncRefStats,
	type SyncRefCharts,
} from "../core/sync-refs-data";
import { getBlockRefRuntime, warmBlockRefIndex } from "../ui/block-ref-inline";
import { buildEmptyState } from "../ui/empty-state";
import { iconBtn, ICON_EXPAND_ALL, ICON_COLLAPSE_ALL } from "../ui/icon-button";
import { buildHeaderCard, type ViewHeaderButtonSpec } from "../ui/header-card";
import { isHeadCollapsed, setHeadCollapsed } from "../ui/head-collapse";

export const SYNC_REFS_VIEW_TYPE = "vault-changelog-sync-refs";

/** 每组首屏条数；超出显示「展开更多」，避免一次铺满上千卡。 */
const PAGE = 40;

type GroupBy = "none" | "file" | "time";

interface Group {
	key: string;
	title: string;
	items: SyncRefItem[];
}

const KIND_OPTIONS: { value: SyncRefKind; label: string }[] = [
	{ value: "all", label: "全部" },
	// 2026-10-29 BH-50：光写「高亮块」会被理解成「全库所有高亮块」，实际只收**被 @ 引用**的。
	// 下拉里没有 tooltip 可用，只能在文案上把口径写全（「高亮块引用」= 被引用的高亮块基准）。
	{ value: "highlight", label: "高亮块引用" },
	{ value: "generic", label: "普通段落" },
];

const SORT_OPTIONS: { value: SyncRefSort; label: string }[] = [
	{ value: "refs", label: "引用最多" },
	{ value: "mtime", label: "最近更新" },
	{ value: "file", label: "文件名" },
	{ value: "theme", label: "主题" },
];

const GROUP_OPTIONS: { value: GroupBy; label: string }[] = [
	{ value: "none", label: "不分组" },
	{ value: "file", label: "按文件" },
	{ value: "time", label: "按时间" },
];

const TIME_BUCKETS = [
	{ key: "today", title: "今天" },
	{ key: "week", title: "近 7 天" },
	{ key: "month", title: "近 30 天" },
	{ key: "older", title: "更早" },
] as const;

function timeBucket(mtime: number): string {
	const now = new Date();
	const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	if (mtime >= startOfToday) return "today";
	const days = (startOfToday - mtime) / 86400000;
	if (days < 7) return "week";
	if (days < 30) return "month";
	return "older";
}

/** 卡片上的相对时间（按时间分组时显示，强化时间维度）。 */
function relativeTime(mtime: number): string {
	const now = new Date();
	const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	if (mtime >= startOfToday) return "今天";
	const days = Math.floor((startOfToday - mtime) / 86400000) + 1;
	if (days <= 1) return "昨天";
	if (days < 7) return `${days} 天前`;
	if (days < 30) return `${Math.floor(days / 7)} 周前`;
	if (days < 365) return `${Math.floor(days / 30)} 个月前`;
	return `${Math.floor(days / 365)} 年前`;
}

function groupItems(items: SyncRefItem[], by: GroupBy): Group[] {
	if (by === "none") return [{ key: "all", title: "", items }];

	if (by === "file") {
		const map = new Map<string, SyncRefItem[]>();
		for (const it of items) {
			const arr = map.get(it.info.file);
			if (arr) arr.push(it);
			else map.set(it.info.file, [it]);
		}
		return Array.from(map.entries()).map(([file, list]) => ({
			key: `file:${file}`,
			title: file,
			items: list,
		}));
	}

	const map = new Map<string, SyncRefItem[]>();
	for (const it of items) {
		const k = timeBucket(it.info.mtime);
		const arr = map.get(k);
		if (arr) arr.push(it);
		else map.set(k, [it]);
	}
	return TIME_BUCKETS.filter((b) => map.has(b.key)).map((b) => ({
		key: `time:${b.key}`,
		title: b.title,
		items: map.get(b.key) as SyncRefItem[],
	}));
}

export class SyncRefsView extends ItemView {
	plugin: VaultChangelog;
	private query = "";
	private kind: SyncRefKind = "all";
	private sort: SyncRefSort = "refs";
	private groupBy: GroupBy = "none";
	private onlyBroken = false;

	private data: SyncRefData | null = null;
	private loading = true;
	private error: string | null = null;

	/** 折叠的分区/分组 key（`ref:section` / `ref:file:xxx` / `unref:time:today`）。 */
	private collapsedGroups = new Set<string>();
	/** 已展开全文的卡片锚点。 */
	private expandedCards = new Set<string>();
	/** 已展开引用列表的卡片锚点。 */
	private expandedRefs = new Set<string>();
	/** 每组的「已显示条数」。 */
	private shownInGroup = new Map<string, number>();
	/** 最近一次 render 产出的全部可折叠 key，供「全部展开/折叠」判断。 */
	private groupKeys: string[] = [];

	private searchDebounced = debounce((q: string) => {
		this.query = q;
		this.refresh();
	}, 160, true);

	private refreshDebounced = debounce(() => {
		if (this.contentEl.isShown && !this.contentEl.isShown()) return;
		void this.reload(true);
	}, 400, true);

	constructor(leaf: WorkspaceLeaf, plugin: VaultChangelog) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return SYNC_REFS_VIEW_TYPE;
	}

	getDisplayText(): string {
		return "同步块管理";
	}

	getIcon(): string {
		return "link";
	}

	async onOpen(): Promise<void> {
		this.contentEl.empty();
		this.contentEl.addClass("vc-sref-root");
		this.registerEvent(this.app.vault.on("modify", () => this.refreshDebounced()));
		this.registerEvent(this.app.vault.on("rename", () => this.refreshDebounced()));
		this.registerEvent(this.app.vault.on("delete", () => this.refreshDebounced()));
		this.registerEvent(this.app.vault.on("create", () => this.refreshDebounced()));
		this.registerDomEvent(this.contentEl, "keydown", (e) => this.onKeyNav(e));
		await this.reload();
	}

	async onClose(): Promise<void> {
		this.contentEl.empty();
	}

	private async reload(silent = false): Promise<void> {
		if (!silent) {
			this.loading = true;
			this.error = null;
			this.render();
		}
		try {
			const rt = getBlockRefRuntime(this.plugin);
			if (!rt.warming) await warmBlockRefIndex(this.plugin, this.plugin.app);
			this.data = buildSyncRefData(rt.index, {
				query: this.query,
				kind: this.kind,
				sort: this.sort,
			});
		} catch (e) {
			this.error = e instanceof Error ? e.message : String(e);
		} finally {
			this.loading = false;
			this.render();
		}
	}

	private refresh(): void {
		const rt = getBlockRefRuntime(this.plugin);
		this.data = buildSyncRefData(rt.index, {
			query: this.query,
			kind: this.kind,
			sort: this.sort,
		});
		this.render();
	}

	/** ↑↓ 在可点卡片 / 引用行之间移动焦点；输入控件内不拦截。 */
	private onKeyNav(e: KeyboardEvent): void {
		if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
		const t = e.target as HTMLElement | null;
		if (t && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA")) {
			return;
		}
		const nodes = Array.from(
			this.contentEl.querySelectorAll<HTMLElement>('[role="button"][tabindex="0"]'),
		);
		const idx = nodes.indexOf(document.activeElement as HTMLElement);
		if (idx < 0) return;
		e.preventDefault();
		const next =
			e.key === "ArrowDown" ? Math.min(idx + 1, nodes.length - 1) : Math.max(idx - 1, 0);
		nodes[next].focus();
	}

	private render(): void {
		const root = this.contentEl;
		const scrollTop = root.scrollTop;
		this.groupKeys = [];
		root.empty();
		root.addClass("vc-sref-root");

		// 头部卡（2026-11-02）：统计 4 格与两张图表是「读了有用、点了没用」的信息，
		// 收进可收的 body；卡头那句摘要留 3 个关键数，收起后仍看得见。工具栏是操作，留在卡外。
		this.renderHeaderCard(root);
		this.renderToolbar(root);

		if (this.loading) {
			root.createDiv({ cls: "vc-sref-loading", text: "正在建立同步块索引…" });
		} else if (this.error) {
			const box = root.createDiv({ cls: "vc-sref-error" });
			box.createDiv({ text: `读取同步块失败：${this.error}` });
			const retry = box.createEl("button", { cls: "vc-sref-btn", text: "重试" });
			retry.addEventListener("click", () => void this.reload());
		} else if (this.data) {
			if (this.onlyBroken) {
				if (this.data.broken.length) {
					this.renderBroken(root, this.data);
				} else {
					root.appendChild(
						buildEmptyState({
							icon: "shield-check",
							text: "没有失效引用",
							sub: "所有同步块的基准都还在。",
						}),
					);
				}
			} else {
				this.renderBroken(root, this.data);
				this.renderSections(root, this.data);
			}
		}

		root.scrollTop = scrollTop;
	}

	/**
	 * 头部卡：卡头 = 标题 +「N 个同步块 · M 处引用 · K 失效」+ 只看失效 + 收起；
	 * body = 统计 4 格（`.vc-sref-hero`）+ 两张图表卡（`.vc-sref-charts`）。
	 *
	 * 为什么把数字同时放两处：卡头是**收起后唯一的上下文**，body 是展开时的完整视图。
	 * 两份来源同一个 `stats` 对象，不会对不上。
	 */
	private renderHeaderCard(root: HTMLElement): void {
		const stats = this.data?.stats;
		const summaryText = stats
			? `${stats.total} 个同步块 · ${stats.refs} 处引用${stats.broken > 0 ? ` · ${stats.broken} 失效` : ""}`
			: "正在建立索引…";
		const buttons: ViewHeaderButtonSpec[] = [
			{
				icon: "shield-alert",
				label: "只看失效",
				title: this.onlyBroken
					? "现在只列失效引用，点一下看全部"
					: "只看基准已经不存在的引用（断链）",
				on: this.onlyBroken,
				onClick: () => {
					this.onlyBroken = !this.onlyBroken;
					this.render();
				},
			},
		];
		buildHeaderCard(root, {
			cls: "vc-sref-headcard",
			icon: "link-2",
			title: "同步块管理",
			summary: {
				text: summaryText,
				title:
					"同步块 = 被 @ 引用的基准（高亮块或段落）；「引用」含引用方与被引用方；「失效」= 基准已被删除 / 改名 / 移动",
			},
			buttons,
			collapsed: isHeadCollapsed(this.plugin, "syncRefs"),
			onToggleCollapsed: (c) => setHeadCollapsed(this.plugin, "syncRefs", c),
			buildBody: (body) => {
				if (!this.data) {
					body.createDiv({ cls: "vc-sref-loading", text: "正在建立同步块索引…" });
					return;
				}
				this.renderStats(body, this.data.stats);
				this.renderCharts(body, this.data.charts);
			},
		});
	}

	private renderStats(root: HTMLElement, stats: SyncRefStats): void {
		const bar = root.createDiv({ cls: "vc-sref-hero" });
		const cells: { label: string; num: string; tone?: "moss" | "clay" }[] = [
			{ label: "同步块", num: String(stats.total) },
			{ label: "引用总数", num: String(stats.refs), tone: "moss" },
			{ label: "失效引用", num: String(stats.broken), tone: stats.broken > 0 ? "clay" : undefined },
			{ label: "覆盖文件", num: String(stats.files) },
		];
		for (const c of cells) {
			const cell = bar.createDiv({ cls: "vc-sref-stat" });
			if (c.tone) cell.addClass(`is-${c.tone}`);
			cell.createDiv({ cls: "vc-sref-stat-num", text: c.num });
			cell.createDiv({ cls: "vc-sref-stat-label", text: c.label });
		}
	}

	private renderCharts(root: HTMLElement, charts: SyncRefCharts): void {
		const total = charts.byKind.highlight + charts.byKind.generic;
		if (!total) return;

		const grid = root.createDiv({ cls: "vc-sref-charts" });

		// ① 来源构成（donut）
		const kindCard = grid.createDiv({ cls: "vc-sref-chart" });
		kindCard.createDiv({ cls: "vc-sref-chart-head", text: "来源构成" });
		const kindBody = kindCard.createDiv({ cls: "vc-sref-chart-kind" });
		const donut = document.createElementNS("http://www.w3.org/2000/svg", "svg");
		donut.setAttribute("viewBox", "0 0 40 40");
		donut.classList.add("vc-sref-donut");
		const radius = 15;
		const circumference = 2 * Math.PI * radius;
		const bgRing = document.createElementNS("http://www.w3.org/2000/svg", "circle");
		bgRing.setAttribute("cx", "20");
		bgRing.setAttribute("cy", "20");
		bgRing.setAttribute("r", String(radius));
		bgRing.setAttribute("fill", "none");
		bgRing.setAttribute("stroke", "var(--background-modifier-border)");
		bgRing.setAttribute("stroke-width", "6");
		donut.appendChild(bgRing);
		const fgRing = document.createElementNS("http://www.w3.org/2000/svg", "circle");
		fgRing.setAttribute("cx", "20");
		fgRing.setAttribute("cy", "20");
		fgRing.setAttribute("r", String(radius));
		fgRing.setAttribute("fill", "none");
		fgRing.setAttribute("stroke", "var(--vc-moss)");
		fgRing.setAttribute("stroke-width", "6");
		fgRing.setAttribute("stroke-linecap", "round");
		fgRing.setAttribute(
			"stroke-dasharray",
			`${(charts.byKind.highlight / total) * circumference} ${circumference}`,
		);
		fgRing.setAttribute("transform", "rotate(-90 20 20)");
		// 没有任何高亮块时不画前景弧，避免 round linecap 在 0 长度处留下一个点
		if (charts.byKind.highlight > 0) donut.appendChild(fgRing);
		donut.setAttribute("role", "img");
		donut.setAttribute(
			"aria-label",
			`高亮块引用 ${charts.byKind.highlight} 个，普通段落 ${charts.byKind.generic} 个`,
		);
		kindBody.appendChild(donut);

		const legend = kindBody.createDiv({ cls: "vc-sref-legend" });
		const addLegend = (color: string, label: string, n: number, tip?: string): void => {
			const row = legend.createDiv({ cls: "vc-sref-legend-row" });
			if (tip) row.setAttribute("title", tip);
			const dot = row.createSpan({ cls: "vc-sref-legend-dot" });
			dot.style.setProperty("background", color);
			row.createSpan({ cls: "vc-sref-legend-label", text: label });
			row.createSpan({ cls: "vc-sref-legend-num", text: String(n) });
		};
		// BH-50：图例也叫「高亮块引用」，与下拉口径一致，并给一行解释
		addLegend(
			"var(--vc-moss)",
			"高亮块引用",
			charts.byKind.highlight,
			"被 @ 引用的高亮块基准数量（不是全库所有高亮块）",
		);
		addLegend("var(--vc-sediment)", "普通段落", charts.byKind.generic, "被 @ 引用的普通段落基准数量");

		// ② 同步块最多的文件
		const fileCard = grid.createDiv({ cls: "vc-sref-chart" });
		fileCard.createDiv({ cls: "vc-sref-chart-head", text: "同步块最多的文件" });
		const maxFile = charts.topFiles[0]?.count ?? 1;
		for (const f of charts.topFiles) {
			const row = fileCard.createDiv({ cls: "vc-sref-chart-row" });
			const name = row.createSpan({
				cls: "vc-sref-chart-name",
				text: f.file.split(/[/\\]/).pop() || f.file,
			});
			name.setAttribute("title", f.file);
			const track = row.createSpan({ cls: "vc-sref-chart-track" });
			const fill = track.createSpan({ cls: "vc-sref-chart-fill" });
			fill.style.width = `${Math.max(6, (f.count / maxFile) * 100)}%`;
			row.createSpan({ cls: "vc-sref-chart-num", text: String(f.count) });
		}

		// ③ 近 30 天新增
		const dayCard = grid.createDiv({ cls: "vc-sref-chart" });
		dayCard.createDiv({ cls: "vc-sref-chart-head", text: "近 30 天新增同步块" });
		const maxDay = Math.max(...charts.daily.map((d) => d.count), 1);
		const spark = document.createElementNS("http://www.w3.org/2000/svg", "svg");
		spark.setAttribute("viewBox", "0 0 120 40");
		spark.classList.add("vc-sref-spark");
		spark.setAttribute(
			"aria-label",
			`近 30 天新增同步块共 ${charts.daily.reduce((s, d) => s + d.count, 0)} 个`,
		);
		const barWidth = 120 / charts.daily.length;
		charts.daily.forEach((d, i) => {
			const barHeight = (d.count / maxDay) * 36;
			const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
			rect.setAttribute("x", String(i * barWidth + 0.5));
			rect.setAttribute("y", String(38 - barHeight));
			rect.setAttribute("width", String(Math.max(1, barWidth - 1.2)));
			rect.setAttribute("height", String(Math.max(1, barHeight)));
			rect.setAttribute("rx", "1");
			rect.setAttribute("fill", "var(--vc-moss)");
			rect.setAttribute("opacity", d.count ? "0.85" : "0.18");
			const tip = document.createElementNS("http://www.w3.org/2000/svg", "title");
			tip.textContent = `${d.date} · ${d.count} 个`;
			rect.appendChild(tip);
			spark.appendChild(rect);
		});
		dayCard.appendChild(spark);
	}

	/**
	 * 工具栏（2026-10-28 · S2 收尾「按钮收敛」）。
	 *
	 * 原来一排 6 个控件（搜索 + 3 个类型按钮 + 排序 select + 分组 select + 2 个切换按钮），
	 * 手机上又挤又长、还像「胶囊汤」。收敛成 4 个：
	 *   搜索 · 「类型」下拉（全部/高亮块/普通段落）· 「排序」下拉（排序 + 分组 + 只看失效）· 展开折叠。
	 *
	 * ⚠️ 菜单必须**延迟到下一 tick** 再弹（`setTimeout(…, 0)`）：Obsidian 里同一 tick 同步 show
	 * 会被触发它的那次点击立刻关掉（见 feedback_menu_click_pitfalls）。
	 */
	private renderToolbar(root: HTMLElement): void {
		const bar = root.createDiv({ cls: "vc-sref-toolbar" });

		const search = bar.createEl("input", {
			cls: "vc-sref-search",
			attr: { type: "search", placeholder: "搜索正文 / 标签 / 文件名 / 锚点" },
		});
		search.value = this.query;
		search.addEventListener("input", () => this.searchDebounced(search.value));

		// ① 类型：一个下拉取代三个按钮
		const kindLabel = KIND_OPTIONS.find((o) => o.value === this.kind)?.label ?? "全部";
		const kindBtn = bar.createEl("button", {
			cls: "vc-sref-menu-btn",
			text: `类型：${kindLabel}`,
		});
		kindBtn.setAttribute("aria-label", "按类型筛选");
		kindBtn.addEventListener("click", (evt) => {
			const menu = new Menu();
			for (const opt of KIND_OPTIONS) {
				menu.addItem((i) =>
					i
						.setTitle(opt.label)
						.setChecked(this.kind === opt.value)
						.onClick(() => {
							this.kind = opt.value;
							this.refresh();
						}),
				);
			}
			const e = evt;
			window.setTimeout(() => menu.showAtMouseEvent(e), 0);
		});

		// ② 排序 + 分组 + 只看失效：合成一个下拉（原来 3 个控件）
		const sortLabel = SORT_OPTIONS.find((o) => o.value === this.sort)?.label ?? "引用最多";
		const sortBtn = bar.createEl("button", {
			cls: "vc-sref-menu-btn",
			text: `排序：${sortLabel}`,
		});
		sortBtn.setAttribute("aria-label", "排序与高级筛选");
		sortBtn.addEventListener("click", (evt) => {
			const menu = new Menu();
			for (const opt of SORT_OPTIONS) {
				menu.addItem((i) =>
					i
						.setTitle(opt.label)
						.setChecked(this.sort === opt.value)
						.onClick(() => {
							this.sort = opt.value;
							this.refresh();
						}),
				);
			}
			menu.addSeparator();
			for (const opt of GROUP_OPTIONS) {
				menu.addItem((i) =>
					i
						.setTitle(opt.label)
						.setChecked(this.groupBy === opt.value)
						.onClick(() => {
							this.groupBy = opt.value;
							this.render();
						}),
				);
			}
			menu.addSeparator();
			menu.addItem((i) =>
				i
					.setTitle("只看失效")
					.setChecked(this.onlyBroken)
					.onClick(() => {
						this.onlyBroken = !this.onlyBroken;
						this.render();
					}),
			);
			const e = evt;
			window.setTimeout(() => menu.showAtMouseEvent(e), 0);
		});

		// ③ 展开 / 折叠（2026-12-05：一颗「全部展开/折叠」语义会翻转 → 拆成两颗固定语义图标钮）
		const allCollapsed =
			this.groupKeys.length > 0 && this.groupKeys.every((k) => this.collapsedGroups.has(k));
		const anyExpanded = this.groupKeys.some((k) => !this.collapsedGroups.has(k));
		const bExpand = iconBtn(bar, ICON_EXPAND_ALL, "全部展开 · 分组", "vc-sref-toggle", () => {
			this.collapsedGroups.clear();
			this.render();
		});
		bExpand.disabled = !allCollapsed;
		const bCollapse = iconBtn(bar, ICON_COLLAPSE_ALL, "全部折叠 · 分组", "vc-sref-toggle-collapse", () => {
			for (const k of this.groupKeys) this.collapsedGroups.add(k);
			this.render();
		});
		bCollapse.disabled = !anyExpanded;
	}

	private renderBroken(root: HTMLElement, data: SyncRefData): void {
		if (!data.broken.length) return;
		const sec = root.createDiv({ cls: "vc-sref-section is-broken" });
		const head = sec.createDiv({ cls: "vc-sref-sec-head" });
		head.createSpan({ cls: "vc-sref-sec-title", text: "失效引用" });
		head.createSpan({ cls: "vc-sref-sec-count", text: `${data.broken.length} 条` });

		for (const b of data.broken) {
			const card = sec.createDiv({ cls: "vc-sref-broken" });
			card.setAttribute("role", "button");
			card.setAttribute("tabindex", "0");
			card.setAttribute("title", "跳到引用处修复");

			const line = card.createDiv({ cls: "vc-sref-broken-line" });
			line.createSpan({ cls: "vc-sref-broken-path", text: `${b.path} · 第 ${b.line} 行` });
			line.createSpan({ cls: "vc-sref-broken-anchor", text: `→ ^${b.anchor}` });
			card.createDiv({
				cls: "vc-sref-broken-hint",
				text: "基准可能已被删除、改名或移动。点击跳到引用处修复。",
			});

			const act = (): void => void this.openAt(b.path, b.line);
			card.addEventListener("click", act);
			card.addEventListener("keydown", (e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					act();
				}
			});
		}
	}

	private renderSections(root: HTMLElement, data: SyncRefData): void {
		const referenced = data.items.filter((i) => i.count > 0);
		const unreferenced = data.items.filter((i) => i.count === 0);

		if (!referenced.length && !unreferenced.length) {
			root.appendChild(
				buildEmptyState({
					icon: "link",
					text: "还没有同步块",
					// BH-50：说清「同步块 = 被 @ 引用的基准」，别让人以为要在别处手动建表
					sub: "在任意笔记里用 @ 引用一个高亮块或段落，它就会出现在这里（引用方与被引用方都算）。",
				}),
			);
			return;
		}

		if (referenced.length) {
			this.renderSection(root, "同步块", referenced, "ref", false);
		}
		if (unreferenced.length) {
			this.renderSection(root, "未被引用", unreferenced, "unref", true);
		}
	}

	private renderSection(
		root: HTMLElement,
		title: string,
		items: SyncRefItem[],
		prefix: string,
		muted: boolean,
	): void {
		const sec = root.createDiv({ cls: `vc-sref-section${muted ? " is-muted" : ""}` });
		const secKey = `${prefix}:section`;
		const collapsed = this.collapsedGroups.has(secKey);
		this.groupKeys.push(secKey);

		const head = sec.createDiv({ cls: "vc-sref-sec-head is-collapsible" });
		head.setAttribute("role", "button");
		head.setAttribute("tabindex", "0");
		head.createSpan({ cls: "vc-sref-chevron", text: collapsed ? "▸" : "▾" });
		head.createSpan({ cls: "vc-sref-sec-title", text: title });
		head.createSpan({ cls: "vc-sref-sec-count", text: `${items.length}` });

		const toggleSec = (): void => {
			if (collapsed) this.collapsedGroups.delete(secKey);
			else this.collapsedGroups.add(secKey);
			this.render();
		};
		head.addEventListener("click", toggleSec);
		head.addEventListener("keydown", (e) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				toggleSec();
			}
		});
		if (collapsed) return;

		const groups = groupItems(items, this.groupBy);
		for (const g of groups) {
			const gkey = `${prefix}:${g.key}`;
			if (this.groupBy !== "none") {
				const gCollapsed = this.collapsedGroups.has(gkey);
				this.groupKeys.push(gkey);
				const gh = sec.createDiv({ cls: "vc-sref-group-head" });
				gh.setAttribute("role", "button");
				gh.setAttribute("tabindex", "0");
				gh.setAttribute("title", g.title);
				gh.toggleClass("is-collapsed", gCollapsed);
				if (this.groupBy === "time") {
					gh.addClass("is-time");
					gh.addClass(`is-${g.key.split(":").pop() ?? "older"}`);
				}
				gh.createSpan({ cls: "vc-sref-chevron", text: gCollapsed ? "▸" : "▾" });
				const groupIcon = gh.createSpan({ cls: "vc-sref-group-icon" });
				setIcon(groupIcon, this.groupBy === "file" ? "folder" : "calendar-clock");
				gh.createSpan({ cls: "vc-sref-group-title", text: g.title });
				gh.createSpan({ cls: "vc-sref-group-count", text: `${g.items.length}` });
				const toggleGroup = (): void => {
					if (gCollapsed) this.collapsedGroups.delete(gkey);
					else this.collapsedGroups.add(gkey);
					this.render();
				};
				gh.addEventListener("click", toggleGroup);
				gh.addEventListener("keydown", (e) => {
					if (e.key === "Enter" || e.key === " ") {
						e.preventDefault();
						toggleGroup();
					}
				});
				if (gCollapsed) continue;
			}

			const list = sec.createDiv({ cls: "vc-sref-list" });
			const shownKey = `${prefix}:${g.key}`;
			const shown = this.shownInGroup.get(shownKey) ?? PAGE;
			for (const item of g.items.slice(0, shown)) {
				list.appendChild(this.buildCard(item, muted));
			}
			if (shown < g.items.length) {
				const more = sec.createEl("button", {
					cls: "vc-sref-more-btn",
					text: `展开更多（剩余 ${g.items.length - shown} 条）`,
				});
				more.addEventListener("click", () => {
					this.shownInGroup.set(shownKey, shown + PAGE);
					this.render();
				});
			}
		}
	}

	private buildCard(item: SyncRefItem, muted: boolean): HTMLElement {
		const card = document.createElement("div");
		const kindCls = item.info.kind === "highlight" ? "is-hl" : "is-generic";
		card.className = `vc-sref-card ${kindCls}${muted ? " is-muted" : ""}${
			this.expandedCards.has(item.info.anchor) ? " is-expanded" : ""
		}`;
		card.setAttribute("role", "button");
		card.setAttribute("tabindex", "0");
		card.setAttribute("title", "点击展开 / 收起全文");

		const top = card.createDiv({ cls: "vc-sref-card-top" });
		top.createSpan({
			cls: `vc-sref-dot ${item.info.kind === "highlight" ? "is-hl" : "is-generic"}`,
		});
		const kindEl = top.createSpan({
			cls: "vc-sref-kind",
			text:
				item.info.kind === "highlight"
					? item.info.theme
						? `高亮块 · ${item.info.theme}`
						: "高亮块"
					: "普通段落",
		});
		// BH-50：徽标上的「高亮块」指的是**被引用的**高亮块基准（B 口径），不是全库高亮块。
		// 这句话必须能看见 —— 用户第一眼就是靠这个徽标理解「这一栏在统计什么」。
		kindEl.setAttribute(
			"title",
			item.info.kind === "highlight"
				? "被引用的高亮块基准：笔记里用 @ 引用了它才算进来（不是全库所有高亮块）"
				: "被引用的普通段落基准",
		);
		const fileEl = top.createSpan({
			cls: "vc-sref-file",
			text: `${item.info.file} · 第 ${item.info.line} 行`,
		});
		fileEl.setAttribute("title", `${item.info.file} · 第 ${item.info.line} 行`);

		// 2026-10-30 用户拍板：「跳转」从卡片上收起来，并入 ⋯ 菜单（菜单第一项就是「跳转到基准」）。
		// 收起后卡片右上角只剩 ⋯；它是**常驻可见**的（触摸端 `@media (hover:none)` 还额外加底色），
		// 所以跳转入口没丢，只是少了一个并列图标。⋯ 的 title 里点名"跳转"就是为补可发现性。
		const more = top.createSpan({ cls: "vc-sref-more", text: "⋯" });
		more.setAttribute("role", "button");
		more.setAttribute("tabindex", "0");
		more.setAttribute("aria-label", "更多操作（含跳转到基准）");
		more.setAttribute("title", "更多操作（含跳转到基准）");
		const openMenu = (): void => {
			const r = more.getBoundingClientRect();
			this.openCardMenu(item, r.right, r.bottom);
		};
		more.addEventListener("click", (e) => {
			e.stopPropagation();
			openMenu();
		});
		more.addEventListener("keydown", (e) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				e.stopPropagation();
				openMenu();
			}
		});

		card.createDiv({ cls: "vc-sref-title", text: item.summary });
		const bodyEl = card.createDiv({ cls: "vc-sref-body", text: item.info.body });
		// 3 行截断 + 「展开 x 字」（2026-10-28 · BH-49）。
		// 折叠字数按 scrollHeight/clientHeight 比例估算——比「共 N 字」更贴近用户说的
		// 「被折叠的字数」，且不依赖具体字号/栏宽。必须在挂载后（rAF）再量，否则尺寸为 0。
		const foldBtn = card.createDiv({ cls: "vc-sref-fold" });
		const paintFold = (): void => {
			if (card.classList.contains("is-expanded")) {
				foldBtn.setText("收起");
				foldBtn.addClass("is-shown");
				return;
			}
			const vis = bodyEl.clientHeight;
			const full = bodyEl.scrollHeight;
			if (full > vis + 2 && item.info.body.length > 0) {
				const hidden = Math.max(1, Math.round(item.info.body.length * (1 - vis / full)));
				foldBtn.setText(`展开 ${hidden} 字`);
				foldBtn.addClass("is-shown");
			} else {
				foldBtn.setText("");
				foldBtn.removeClass("is-shown");
			}
		};
		foldBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			toggleCard();
			paintFold();
		});
		window.requestAnimationFrame(paintFold);

		if (item.info.tags.length) {
			const tags = card.createDiv({ cls: "vc-sref-tags" });
			for (const t of item.info.tags.slice(0, 3)) {
				tags.createSpan({ cls: "vc-sref-tag", text: `#${t}` });
			}
			if (item.info.tags.length > 3) {
				tags.createSpan({ cls: "vc-sref-tag", text: `+${item.info.tags.length - 3}` });
			}
		}

		if (this.groupBy === "time") {
			card.createDiv({ cls: "vc-sref-ago", text: relativeTime(item.info.mtime) });
		}

		this.buildRefsRow(card, item);

		const toggleCard = (): void => {
			if (this.expandedCards.has(item.info.anchor)) {
				this.expandedCards.delete(item.info.anchor);
			} else {
				this.expandedCards.add(item.info.anchor);
			}
			card.toggleClass("is-expanded", this.expandedCards.has(item.info.anchor));
			paintFold(); // 展开/收起后同步「展开 x 字 / 收起」文案
		};
		card.addEventListener("click", toggleCard);
		card.addEventListener("keydown", (e) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				toggleCard();
			}
		});
		return card;
	}

	private buildRefsRow(card: HTMLElement, item: SyncRefItem): void {
		const refsRow = card.createDiv({ cls: "vc-sref-refs-row" });
		if (item.count === 0) {
			refsRow.createDiv({ cls: "vc-sref-refs is-empty", text: "未被引用" });
			return;
		}

		const expanded = this.expandedRefs.has(item.info.anchor);
		const toggle = refsRow.createEl("button", { cls: "vc-sref-ref-toggle" });
		toggle.setText(`${expanded ? "▾" : "▸"} 被 ${item.count} 处引用`);
		toggle.setAttribute("aria-expanded", String(expanded));

		const refList = refsRow.createDiv({ cls: "vc-sref-ref-list" });
		refList.toggleClass("is-collapsed", !expanded);
		for (const u of item.uses) {
			const row = refList.createDiv({ cls: "vc-sref-ref" });
			row.setAttribute("role", "button");
			row.setAttribute("tabindex", "0");
			row.setText(`${u.path} · 第 ${u.line} 行`);
			// BX-24：这一行也是 ellipsis，但原来没有 title —— 路径被截断后完全看不到全名
			row.setAttribute("title", `${u.path} · 第 ${u.line} 行（点击跳转）`);
			const go = (e: Event): void => {
				e.stopPropagation();
				void this.openAt(u.path, u.line);
			};
			row.addEventListener("click", go);
			row.addEventListener("keydown", (e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					e.stopPropagation();
					go(e);
				}
			});
		}

		toggle.addEventListener("click", (e) => {
			e.stopPropagation();
			const open = this.expandedRefs.has(item.info.anchor);
			if (open) this.expandedRefs.delete(item.info.anchor);
			else this.expandedRefs.add(item.info.anchor);
			toggle.setText(`${open ? "▸" : "▾"} 被 ${item.count} 处引用`);
			toggle.setAttribute("aria-expanded", String(!open));
			refList.toggleClass("is-collapsed", open);
		});
	}

	private openCardMenu(item: SyncRefItem, x: number, y: number): void {
		const menu = new Menu();
		menu.addItem((i) =>
			i
				.setTitle("跳转到基准")
				.setIcon("arrow-up-right")
				.onClick(() => void this.openAt(item.info.file, item.info.line)),
		);
		menu.addSeparator();
		menu.addItem((i) =>
			i
				.setTitle("复制嵌入（![[…]]）")
				.setIcon("file-symlink")
				.onClick(() => void this.copyEmbed(item)),
		);
		menu.addItem((i) =>
			i
				.setTitle("复制块链接")
				.setIcon("link")
				.onClick(() => void this.copyBlockLink(item)),
		);
		menu.addItem((i) =>
			i
				.setTitle("复制正文")
				.setIcon("copy")
				.onClick(() => void this.copyText(item.info.body, "已复制正文")),
		);
		if (item.uses.length) {
			menu.addItem((i) =>
				i
					.setTitle(`复制全部引用位置（${item.uses.length}）`)
					.setIcon("list")
					.onClick(() => {
						const text = item.uses.map((u) => `${u.path} · 第 ${u.line} 行`).join("\n");
						void this.copyText(text, "已复制引用位置");
					}),
			);
		}
		menu.showAtPosition({ x, y });
	}

	private linkpathOf(item: SyncRefItem): string {
		const file = this.app.vault.getAbstractFileByPath(item.info.file);
		return file instanceof TFile
			? this.app.metadataCache.fileToLinktext(file, "", true)
			: fallbackLinkpath(item.info.file).replace(/\.md$/i, "");
	}

	private async copyEmbed(item: SyncRefItem): Promise<void> {
		await this.copyText(`!${blockRefText(this.linkpathOf(item), item.info.anchor)}`, "已复制嵌入");
	}

	private async copyBlockLink(item: SyncRefItem): Promise<void> {
		await this.copyText(blockRefText(this.linkpathOf(item), item.info.anchor), "已复制块链接");
	}

	private async copyText(text: string, okMsg: string): Promise<void> {
		try {
			await navigator.clipboard.writeText(text);
			new Notice(okMsg);
		} catch {
			new Notice("复制失败，请检查剪贴板权限");
		}
	}

	private async openAt(path: string, line: number): Promise<void> {
		await this.app.workspace.openLinkText(path, "/", false);
		const md = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!md) return;
		const pos = { line: Math.max(0, line - 1), ch: 0 };
		if (md.getMode() === "preview") {
			md.leaf.setEphemeralState({ line: pos.line, ch: 0, scroll: true });
			return;
		}
		md.editor.setCursor(pos);
		md.editor.scrollIntoView({ from: pos, to: pos }, true);
	}
}
