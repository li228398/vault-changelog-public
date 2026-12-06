// 频道视图（2026-11-22）：左频道 + 右文档流，像刷信息流一样读完一个主题。
// ------------------------------------------------------------------
// 上游方案：WorkBuddy产出/新仓库变动插件设计/频道视图-方案探讨/
//
// 边界（改之前先读）：
//   · 判定只用 metadataCache + stat（不读正文），摘要单独懒读可见条目；
//   · 计数与流同源（`buildFeed` 的长度），不另写 count；
//   · 形态只靠容器类 `.is-mobile` / `.is-narrow` 切，JS 里不分叉；
//   · 本视图是**主区视图**：移动端侧栏会被 reconcileMobileSidebarViews 直接 detach。
//
// 三种结局（都写真实字段，刷完退出状态仍在）：
//   打开细读 → 未读的记「在读」（已读/在读不动，点开≠读完）；然后打开笔记
//   稍后     → 「计划日期」= 今天 + 7（只写这一个键），本次会话内从流里移出
//   不再推荐 → settings.channelMuted[频道] 记 30 天，不碰阅读状态、不碰标签

import {
	Component,
	ItemView,
	MarkdownRenderer,
	type App,
	Modal,
	Notice,
	Platform,
	TFile,
	WorkspaceLeaf,
	debounce,
	setIcon,
} from "obsidian";
import type VaultChangelog from "../main";
import { getReadingStatus, setReadingStatus } from "../reading-status";
import { buildEmptyState } from "../ui/empty-state";
import {
	buildDocMeta,
	collectPropKeys,
	passesFilters,
	PROP_OP_LABEL,
	type DocMeta,
	type FilterChip,
	type FilterKind,
	type PropOp,
} from "../core/search-filter";
import { readBookmarkPaths } from "../core/bookmark-source";
import {
	addMute,
	buildFeed,
	channelSubtitle,
	clipMarkdown,
	deriveBookmarkChannel,
	deriveDomainChannels,
	excerptOf,
	pruneMutes,
	visibleSlice,
	DOMAIN_MIN_COUNT,
	MUTE_DAYS,
	type ChannelDef,
	type ChannelSort,
	type DerivedChannel,
} from "../core/channel-model";
import { dateKey } from "../utils/date";
import { openMoreMenu } from "../ui/more-menu";
import { ModalShell } from "../ui/modal-shell";

export const CHANNEL_VIEW_TYPE = "vault-changelog-channel";

/** 每批条数。 */
const PAGE = 30;
/**
 * 容器窄于此宽度即单栏。
 * 用 640（与 CSS 的 `max-width: 640px` 同一档）：左栏固定 220px，再窄下去
 * 右侧卡片放标题 + 三个出口就会开始互相挤。
 */
const NARROW_MIN = 640;

const SORT_OPTIONS: { value: ChannelSort; label: string; hint: string }[] = [
	{ value: "recent", label: "最近", hint: "最近修改的在前" },
	{ value: "unreadFirst", label: "未读优先", hint: "未读 → 在读 → 已读" },
	{ value: "idle", label: "久未动", hint: "最久没碰的在前" },
	{ value: "shuffle", label: "随机", hint: "当天顺序固定，隔天换" },
	{ value: "bookmark", label: "书签顺序", hint: "按 Obsidian 书签栏里的先后（仅书签频道）" },
];
const SORT_ICONS: Record<ChannelSort, string> = {
	recent: "clock",
	unreadFirst: "eye",
	idle: "hourglass",
	shuffle: "shuffle",
	bookmark: "bookmark",
};

/** 定义面板里可选的属性类别（只列能和"单值 + 判断"表达的）。 */
const KIND_OPTIONS: { value: FilterKind; label: string }[] = [
	{ value: "tag", label: "标签" },
	{ value: "path", label: "路径" },
	{ value: "status", label: "阅读状态" },
	{ value: "rating", label: "评分" },
	{ value: "progress", label: "阅读进度" },
	{ value: "prop", label: "任意属性" },
];

const PROP_OPS: PropOp[] = ["contains", "eq", "anyOf", "num", "date", "empty", "notEmpty"];

function baseName(path: string): string {
	const p = path.split("/").pop() ?? path;
	return p.replace(/\.md$/i, "");
}

function relTime(mtime: number): string {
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



export class ChannelView extends ItemView {
	private plugin: VaultChangelog;
	private rootEl: HTMLElement | null = null;
	private closed = false;

	/** 全库元数据（一次刷新只建一遍，切频道不再重算）。 */
	private metas: DocMeta[] = [];
	/** 领域派生频道（含 <门槛 的，用于「更多领域」）。 */
	private derived: DerivedChannel[] = [];
	/** Obsidian 原生书签派生出的单一频道（没有书签时为 null）。 */
	private bookmarkChannel: ChannelDef | null = null;
	/** 当前所有频道（派生 + 书签 + 自建）。 */
	private channels: ChannelDef[] = [];
	/** channelId → 已排序的完整流。 */
	private feeds = new Map<string, DocMeta[]>();
	/** 摘要缓存：path → 两行文本。 */
	private summaryCache = new Map<string, string>();
	/** 正在读的路径：render 与 appendMore 可能同时触发，避免同一篇读两遍。 */
	private summarizing = new Set<string>();
	/** 右侧预览：当前选中的笔记（桌面宽屏） */
	private peekPath: string | null = null;
	/** 预览正文缓存（path → 原文，二次点击不再读盘） */
	private peekCache = new Map<string, string>();
	/** 预览渲染序号：快速切换时丢弃过期结果 */
	private peekSeq = 0;
	/** 预览区 Markdown 渲染组件（切条目先 unload，避免旧组件的代码块监听残留） */
	private peekComp: Component | null = null;
	private peekEl: HTMLElement | null = null;
	/** 本次会话内「稍后」的：channelId → path 集合（落盘只写计划日期）。 */
	private sessionHidden = new Map<string, Set<string>>();

	private activeId = "";
	private shown = PAGE;
	private loading = true;
	private error: string | null = null;
	/** 渲染序号：摘要异步回来时若已切频道 / 重渲染，则丢弃。 */
	private renderSeq = 0;
	/** 当前的流容器（追加卡片时用，避免整页重绘丢滚动位置）。 */
	private flowEl: HTMLElement | null = null;
	/** 上次追加时间：挡住程序化滚动触发的连环加载。 */
	private lastAppendAt = 0;
	/** 视图不可见时收到 vault 变更 → 只记脏，等切回来再刷。 */
	private dirty = false;

	/** 移动端 / 窄容器：频道列表是否作为覆盖层推开。 */
	private navOpen = false;
	/** 「更多领域」是否展开。 */
	private moreDomains = false;
	private narrowApplied: boolean | null = null;
	private widePeekApplied: boolean | null = null;
	private sizeObserver: ResizeObserver | null = null;

	private refreshDebounced = debounce(() => {
		if (this.closed) return;
		// 不可见时不重算（后台标签页也会收到 vault.modify：1500 篇 × 每个频道重算一遍不便宜）
		if (!this.isVisible()) {
			this.dirty = true;
			return;
		}
		this.dirty = false;
		this.rebuild();
		this.render();
	}, 600);

	constructor(leaf: WorkspaceLeaf, plugin: VaultChangelog) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return CHANNEL_VIEW_TYPE;
	}

	getDisplayText(): string {
		return "频道";
	}

	getIcon(): string {
		return "rss";
	}

	async onOpen(): Promise<void> {
		this.closed = false;
		this.contentEl.empty();
		this.contentEl.addClass("vc-ch-root");
		// 四个事件分开注册（vault.on 的重载不接受联合字面量）
		const onChange = (): void => {
			this.refreshDebounced();
		};
		this.registerEvent(this.app.vault.on("modify", onChange));
		this.registerEvent(this.app.vault.on("create", onChange));
		this.registerEvent(this.app.vault.on("delete", onChange));
		this.registerEvent(this.app.vault.on("rename", onChange));
		// 切回本视图时把"后台攒下的脏数据"补刷一次
		this.registerEvent(
			this.app.workspace.on("layout-change", () => {
				if (!this.dirty || this.closed || !this.isVisible()) return;
				this.dirty = false;
				this.rebuild();
				this.render();
			}),
		);
		this.registerDomEvent(this.contentEl, "keydown", (e) => this.onKeyDown(e));

		this.rebuild();
		this.render();

		const container = this.contentEl;
		if (typeof ResizeObserver !== "undefined") {
			let raf = 0;
			this.sizeObserver = new ResizeObserver(() => {
				if (raf) window.cancelAnimationFrame(raf);
				raf = window.requestAnimationFrame(() => {
					raf = 0;
					if (this.closed || !this.rootEl) return;
					if (this.layoutChanged()) this.render();
				});
			});
			this.sizeObserver.observe(container);
		}
		window.requestAnimationFrame(() => {
			if (this.closed || !this.rootEl) return;
			if (this.layoutChanged()) this.render();
		});
	}

	async onClose(): Promise<void> {
		this.closed = true;
		this.dirty = false;
		this.peekSeq++;
		this.peekComp?.unload();
		this.peekComp = null;
		this.sizeObserver?.disconnect();
		this.sizeObserver = null;
		this.rootEl = null;
		this.flowEl = null;
		this.peekEl = null;
		this.feeds.clear();
		this.metas = [];
		this.contentEl.empty();
	}

	// ── 数据 ────────────────────────────────────────────────────────

	private isNarrow(): boolean {
		if (Platform.isMobile) return false;
		const w = this.rootEl?.clientWidth ?? 0;
		return w > 0 && w < NARROW_MIN;
	}

	/** 是否真的显示着（后台标签页 / 折叠的侧栏不算）。 */
	private isVisible(): boolean {
		const el = this.containerEl as HTMLElement & { isShown?: () => boolean };
		if (typeof el.isShown === "function") return el.isShown();
		return el.offsetParent !== null;
	}

	/** 单栏（移动端 / 窄容器）时频道列表是覆盖层。 */
	private isSinglePane(): boolean {
		return Platform.isMobile || this.isNarrow();
	}

	/** 宽屏才分第三栏做正文预览；窄一点就退回"点卡片开预览弹窗"。 */
	private isWidePeek(): boolean {
		if (Platform.isMobile || this.isNarrow()) return false;
		const w = this.rootEl?.clientWidth ?? 0;
		return w >= 1080;
	}

	private layoutChanged(): boolean {
		return this.isNarrow() !== this.narrowApplied || this.isWidePeek() !== this.widePeekApplied;
	}

	private customChannels(): ChannelDef[] {
		return (this.plugin.settings.channels ?? []).filter(Boolean);
	}

	private rebuild(): void {
		this.loading = true;
		this.error = null;
		try {
			const now = Date.now();
			const roots = this.plugin.settings.kmTagRoots ?? ["关键词"];
			const files = this.app.vault.getMarkdownFiles();

			// 1) 标签（领域派生用）——只读 metadataCache
			const tagInput = files.map((f) => ({
				path: f.path,
				tags: (this.app.metadataCache.getFileCache(f)?.tags ?? []).map((t) => t.tag.replace(/^#/, "")),
			}));
			this.derived = deriveDomainChannels(tagInput, roots);
			// 书签：官方数据只读，这里只取路径快照；排序保持用户拖出来的顺序。
			this.bookmarkChannel = deriveBookmarkChannel(readBookmarkPaths(this.app))?.def ?? null;

			// 2) 频道清单：派生在前，书签居中，自建在后
			const prefs = this.plugin.settings.channelPrefs ?? {};
			const bmSort = prefs.bookmark?.sort;
			if (this.bookmarkChannel && bmSort) {
				this.bookmarkChannel = { ...this.bookmarkChannel, sort: bmSort };
			}
			const derivedDefs = this.derived.map((d) => {
				const p = prefs[d.def.id];
				return p?.sort ? { ...d.def, sort: p.sort } : d.def;
			});
			this.channels = [
				...derivedDefs,
				...(this.bookmarkChannel ? [this.bookmarkChannel] : []),
				...this.customChannels(),
			];

			// 3) 全库 DocMeta：只装所有频道用到的属性键
			const propNames = new Set<string>();
			for (const c of this.channels) for (const k of collectPropKeys(c.chips)) propNames.add(k);
			const keys = [...propNames];
			this.metas = files.map((f) => buildDocMeta(this.app, f, now, keys));

			// 4) 每个频道求值一次（切频道即时出首屏）
			const mutedMap = pruneMutes(this.plugin.settings.channelMuted ?? {}, now);
			this.feeds.clear();
			for (const c of this.channels) {
				const feed = buildFeed(this.metas, c, { nowMs: now, muted: mutedMap[c.id] });
				const hidden = this.sessionHidden.get(c.id);
				this.feeds.set(c.id, hidden ? feed.filter((m) => !hidden.has(m.path)) : feed);
			}

			// 5) 当前频道：上次选中的 → 第一个够门槛的 → 第一个
			if (!this.channels.some((c) => c.id === this.activeId)) {
				const last = this.plugin.settings.channelLastId;
				const fallback =
					this.channels.find((c) => c.id === last) ??
					this.channels.find((c) => c.source === "domain" && (this.feeds.get(c.id)?.length ?? 0) >= DOMAIN_MIN_COUNT) ??
					this.channels[0];
				this.activeId = fallback?.id ?? "";
				this.shown = this.currentBatch();
			}
		} catch (e) {
			this.error = e instanceof Error ? e.message : String(e);
		} finally {
			this.loading = false;
		}
	}

	private activeChannel(): ChannelDef | null {
		return this.channels.find((c) => c.id === this.activeId) ?? null;
	}

	private activeFeed(): DocMeta[] {
		return this.feeds.get(this.activeId) ?? [];
	}

	private currentBatch(): number {
		return this.activeChannel()?.batchSize ?? PAGE;
	}

	// ── 渲染骨架 ────────────────────────────────────────────────────

	private render(): void {
		const root = this.contentEl;
		const flow = root.querySelector<HTMLElement>(".vc-ch-flow");
		const scrollTop = flow?.scrollTop ?? 0;
		this.renderSeq++;
		this.flowEl = null;
		this.peekEl = null;
		root.empty();
		const el = root.createDiv({ cls: "vc-ch" });
		this.rootEl = el;
		const mobile = Platform.isMobile;
		const narrow = this.isNarrow();
		const wide = this.isWidePeek();
		this.narrowApplied = narrow;
		this.widePeekApplied = wide;
		el.toggleClass("is-mobile", mobile);
		el.toggleClass("is-narrow", narrow);
		el.toggleClass("is-peek", wide);
		el.toggleClass("is-nav-open", this.isSinglePane() && this.navOpen);

		const nav = el.createDiv({ cls: "vc-ch-nav" });
		const main = el.createDiv({ cls: "vc-ch-main" });
		this.renderNav(nav);
		this.renderMain(main);
		if (wide) {
			const peek = el.createDiv({ cls: "vc-ch-peek" });
			this.peekEl = peek;
			this.renderPeek();
		}
		const nextFlow = el.querySelector<HTMLElement>(".vc-ch-flow");
		if (nextFlow && scrollTop > 0) nextFlow.scrollTop = scrollTop;
		void this.loadSummaries();
	}

	private renderNav(nav: HTMLElement): void {
		const head = nav.createDiv({ cls: "vc-ch-nav-head" });
		head.createDiv({ cls: "vc-ch-nav-title", text: "频道" });
		const add = head.createEl("button", {
			cls: "vc-ch-nav-new",
			attr: { "aria-label": "新建频道", title: "新建频道" },
		});
		setIcon(add, "plus");
		add.title = "新建频道";
		add.addEventListener("click", () => this.openEditor());

		// 移动端没有 Esc：覆盖层必须有一颗明确的关闭键，否则点错了只能选个频道退出
		if (this.isSinglePane() && this.navOpen) {
			const close = head.createEl("button", {
				cls: "vc-ch-nav-new is-close",
				attr: { "aria-label": "关闭频道列表", title: "关闭频道列表" },
			});
			setIcon(close, "x");
			close.title = "关闭频道列表";
			close.addEventListener("click", () => {
				this.navOpen = false;
				this.render();
			});
		}

		const domainBig = this.derived.filter((d) => d.count >= DOMAIN_MIN_COUNT);
		const domainSmall = this.derived.filter((d) => d.count < DOMAIN_MIN_COUNT);

		this.navSection(nav, "领域 · 自动");
		for (const d of domainBig) this.navRow(nav, d.def, false);
		if (domainSmall.length) {
			const more = nav.createDiv({ cls: "vc-ch-nav-more" });
			more.setAttribute("role", "button");
			more.tabIndex = 0;
			more.setText(`${this.moreDomains ? "收起" : `更多领域（${domainSmall.length}）`}`);
			const toggle = (): void => {
				this.moreDomains = !this.moreDomains;
				this.render();
			};
			more.addEventListener("click", toggle);
			more.addEventListener("keydown", (e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					toggle();
				}
			});
			if (this.moreDomains) for (const d of domainSmall) this.navRow(nav, d.def, false);
		}
		if (!this.derived.length) {
			nav.createDiv({ cls: "vc-ch-nav-hint", text: "还没有领域标签（`关键词/<领域>/*`）" });
		}

		if (this.bookmarkChannel) {
			this.navSection(nav, "收藏 · Obsidian 书签");
			this.navRow(nav, this.bookmarkChannel, false);
		}

		this.navSection(nav, "我的频道 · 自建");
		const customs = this.customChannels();
		for (const c of customs) this.navRow(nav, c, true);
		if (!customs.length) {
			const hint = nav.createDiv({ cls: "vc-ch-nav-hint" });
			hint.createSpan({ text: "还没有自建频道，" });
			const link = hint.createSpan({ cls: "vc-ch-link", text: "新建一个" });
			link.setAttribute("role", "button");
			link.tabIndex = 0;
			link.addEventListener("click", () => this.openEditor());
			link.addEventListener("keydown", (e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					this.openEditor();
				}
			});
		}
	}

	private navSection(nav: HTMLElement, title: string): void {
		nav.createDiv({ cls: "vc-ch-nav-group", text: title });
	}

	private navRow(nav: HTMLElement, def: ChannelDef, custom: boolean): void {
		const count = this.feeds.get(def.id)?.length ?? 0;
		const row = nav.createDiv({ cls: "vc-ch-nav-row" });
		row.dataset.channelId = def.id;
		row.setAttribute("role", "button");
		row.tabIndex = 0;
		if (def.id === this.activeId) row.addClass("is-active");
		const dotKind =
			def.source === "bookmark" ? "is-bookmark" : custom ? "is-custom" : "is-domain";
		row.createDiv({ cls: `vc-ch-nav-dot ${dotKind}` });
		row.createDiv({ cls: "vc-ch-nav-name", text: def.name });
		row.createDiv({ cls: "vc-ch-nav-count", text: String(count) });
		const visits = this.plugin.settings.channelViewCounts?.[def.id] ?? 0;
		if (visits > 0) {
			const badge = row.createSpan({ cls: "vc-ch-nav-visits", text: String(visits) });
			badge.title = `「${def.name}」已浏览 ${visits} 次`;
		}
		if (custom) {
			const edit = row.createEl("button", {
				cls: "vc-ch-nav-edit",
				attr: { "aria-label": `编辑「${def.name}」`, title: `编辑「${def.name}」` },
			});
			setIcon(edit, "pencil");
			edit.title = `编辑「${def.name}」`;
			edit.addEventListener("click", (e) => {
				e.stopPropagation();
				this.openEditor(def);
			});
		}
		const pick = (): void => this.selectChannel(def.id);
		row.addEventListener("click", pick);
		row.addEventListener("keydown", (e) => {
			// 行里还嵌着「编辑」按钮：焦点在按钮上时 Enter 会先触发按钮 click，
			// 这里再 select 一次会把刚打开的编辑框对错频道 —— 只认行本身。
			if (e.target !== row) return;
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				pick();
			}
		});
	}

	private selectChannel(id: string): void {
		if (id === this.activeId) {
			if (this.navOpen) {
				this.navOpen = false;
				this.render();
			}
			return;
		}
		this.activeId = id;
		this.shown = this.currentBatch();
		this.peekPath = null;
		this.peekSeq++;
		this.plugin.settings.channelLastId = id;
		// 浏览次数：只统计"用户主动点开另一个频道"，重建/刷新不加数。
		const counts = this.plugin.settings.channelViewCounts ?? {};
		counts[id] = (counts[id] ?? 0) + 1;
		this.plugin.settings.channelViewCounts = counts;
		void this.plugin.saveSettings();
		this.navOpen = false;
		this.render();
		// 频道多了以后，右侧流是新的，但左侧选中项可能在可视区外
		this.rootEl
			?.querySelector<HTMLElement>(".vc-ch-nav-row.is-active")
			?.scrollIntoView({ block: "nearest" });
	}

	private renderMain(main: HTMLElement): void {
		const def = this.activeChannel();
		const feed = this.activeFeed();

		const top = main.createDiv({ cls: "vc-ch-top" });
		if (this.isSinglePane()) {
			const menu = top.createEl("button", {
				cls: "vc-ch-top-btn vc-ch-navtoggle",
				attr: { "aria-label": "频道列表", title: "频道列表" },
			});
			setIcon(menu, "menu");
			menu.title = "频道列表";
			menu.addEventListener("click", () => {
				this.navOpen = !this.navOpen;
				this.render();
			});
		}
		if (def) {
			top.createDiv({ cls: "vc-ch-top-name", text: def.name });
			top.createDiv({ cls: "vc-ch-top-count", text: channelSubtitle(def, feed.length) });
			top.createDiv({ cls: "vc-ch-top-fill" });
			const sortWrap = top.createDiv({ cls: "vc-ch-sort" });
			// 「书签顺序」只对书签频道有意义：其它频道没有路径序，选了会变成不排序的乱序。
			const sortOptions = SORT_OPTIONS.filter(
				(s) => s.value !== "bookmark" || def.source === "bookmark",
			);
			// 2026-11-23：从一排按钮收敛成一颗「↕ 当前排序 ▾」，点开菜单切换。
			const current = sortOptions.find((s) => s.value === def.sort) ?? sortOptions[0];
					// V1（2026-12-05）：↕ / ▾ 两个字符图标换成线性图标，和全站图标口径一致。
					const toggle = sortWrap.createEl("button", {
						cls: "vc-ch-sort-toggle",
						attr: {
							"aria-haspopup": "menu",
							"aria-label": `排序：${current.label}`,
							title: `排序：${current.label}。点开切换 · ${sortOptions.map((s) => s.hint).join("；")}`,
						},
					});
					const sortIco = toggle.createSpan({ cls: "vc-ch-sort-ico" });
					setIcon(sortIco, "arrow-up-down");
					toggle.createSpan({ cls: "vc-ch-sort-label", text: current.label });
					const caret = toggle.createSpan({ cls: "vc-ch-sort-caret" });
					setIcon(caret, "chevron-down");
			toggle.addEventListener("click", (evt) => {
				evt.stopPropagation();
				openMoreMenu(
					sortOptions.map((s) => ({
						label: s.label,
						icon: SORT_ICONS[s.value],
						checked: s.value === def.sort,
						group: "排序方式",
						onClick: () => this.setSort(s.value),
					})),
					{ evt, anchorEl: toggle },
				);
			});
		} else {
			top.createDiv({ cls: "vc-ch-top-name", text: "频道" });
			top.createDiv({ cls: "vc-ch-top-fill" });
		}

		const flow = main.createDiv({ cls: "vc-ch-flow" });
		if (this.loading) {
			flow.createDiv({ cls: "vc-ch-loading", text: "正在整理频道…" });
			return;
		}
		if (this.error) {
			const box = flow.createDiv({ cls: "vc-ch-error" });
			box.createDiv({ text: `读取频道失败：${this.error}` });
			const retry = box.createEl("button", { cls: "vc-ch-btn", text: "重试" });
			retry.addEventListener("click", () => {
				this.rebuild();
				this.render();
			});
			return;
		}
		if (!def) {
			flow.appendChild(
				buildEmptyState({
					icon: "rss",
					text: "还没有频道",
					sub: "领域频道会在有 `关键词/<领域>/*` 标签后自动出现；也可以自己组合条件建一个。",
					action: { label: "新建频道", onClick: () => this.openEditor() },
				}),
			);
			return;
		}
		if (!feed.length) {
			flow.appendChild(
				buildEmptyState({
					icon: "inbox",
					text: "这个频道暂时没有内容",
					sub: "条件收紧过头，或还没写这类笔记。可以改改条件，或等新笔记进来。",
					action: { label: "编辑条件", onClick: () => this.openEditor(def) },
				}),
			);
			return;
		}

		this.flowEl = flow;
		const batch = this.currentBatch();
		this.shown = Math.min(feed.length, Math.max(batch, this.shown));
		for (const m of feed.slice(0, this.shown)) this.renderCard(flow, m);
		this.renderMoreHint(flow, feed.length);
		flow.addEventListener("scroll", () => this.onFlowScroll());
	}

	/** 「还有更多」提示（追加完重画这一个元素即可，不整页重绘）。 */
	private renderMoreHint(flow: HTMLElement, total: number): void {
		flow.querySelector(".vc-ch-more")?.remove();
		if (this.shown >= total) return;
		const more = flow.createDiv({
			cls: "vc-ch-more",
			text: `已显示 ${this.shown} / ${total} · 继续向下滚动自动加载`,
		});
		more.dataset.more = "1";
	}

	/**
	 * 追加下一批（不重绘整页）。
	 *
	 * 为什么不用「改 shown 后 render()」：重绘要把 scrollTop 写回去，而写回会再触发一次
	 * scroll 事件 —— 只要内容够长就会连续追加，等于一进页面就把全库加载完。
	 */
	private onFlowScroll(): void {
		const flow = this.flowEl;
		if (!flow) return;
		if (flow.scrollTop + flow.clientHeight < flow.scrollHeight - 240) return;
		const now = Date.now();
		if (now - this.lastAppendAt < 120) return;
		this.lastAppendAt = now;
		this.appendMore();
	}

	private appendMore(): void {
		const flow = this.flowEl;
		if (!flow) return;
		const feed = this.activeFeed();
		if (this.shown >= feed.length) return;
		const next = feed.slice(this.shown, Math.min(feed.length, this.shown + this.currentBatch()));
		if (!next.length) return;
		const hint = flow.querySelector<HTMLElement>(".vc-ch-more");
		for (const m of next) this.renderCard(flow, m, hint ?? undefined);
		this.shown += next.length;
		this.renderMoreHint(flow, feed.length);
		void this.loadSummaries();
	}

	/** 标签展示：去掉标签根前缀（关键词/领域/郑州 → 领域/郑州）。 */
	private tagLabel(tag: string): string {
		const roots = this.plugin.settings.kmTagRoots ?? ["关键词"];
		for (const r of roots) {
			const root = (r ?? "").trim().replace(/\/+$/, "");
			if (root && tag.startsWith(root + "/")) return tag.slice(root.length + 1);
		}
		return tag;
	}

	/**
	 * 信息流卡片：标题（最多两行）+ 正文摘录（三行）+ 一行元信息。
	 * 动作按钮不放卡里 —— 它们是"读完预览之后"的决定，放进右侧预览区。
	 */
	private renderCard(flow: HTMLElement, m: DocMeta, before?: HTMLElement): void {
		const card = flow.createDiv({ cls: "vc-ch-card" });
		if (before) flow.insertBefore(card, before);
		card.dataset.path = m.path;
		card.tabIndex = 0;
		card.setAttribute("role", "button");
		card.setAttribute("aria-label", `${baseName(m.path)}，回车打开全文`);
		if (m.path === this.peekPath) card.addClass("is-selected");

		const title = baseName(m.path);
		card.createDiv({
			cls: "vc-ch-card-title",
			text: title.length > 60 ? `${title.slice(0, 60)}…` : title,
		});

		const excerpt = card.createDiv({ cls: "vc-ch-card-excerpt" });
		excerpt.dataset.excerptPath = m.path;
		const cached = this.summaryCache.get(m.path);
		// 未读完先占位，避免 30 条摘录陆续回来把下面的卡片顶来顶去
		excerpt.setText(cached === undefined ? "…" : cached || "（这篇还没有正文）");

		const meta = card.createDiv({ cls: "vc-ch-card-meta" });
		meta.createSpan({ text: relTime(m.mtime) });
		meta.createSpan({ text: m.status || "未读" });
		if (m.rating > 0) meta.createSpan({ text: `评分 ${m.rating}` });
		if (m.plan) meta.createSpan({ text: `计划 ${m.plan}` });
		const tags = m.tags
			.filter((t) => t.trim())
			.slice(0, 3)
			.map((t) => this.tagLabel(t));
		if (tags.length) meta.createSpan({ cls: "vc-ch-card-tags", text: tags.join(" · ") });

		card.addEventListener("click", () => this.selectCard(m.path));
		card.addEventListener("dblclick", () => void this.openRead(m.path));
		card.addEventListener("keydown", (e) => {
			const k = e.key.toLowerCase();
			if (e.key === "Enter") {
				e.preventDefault();
				void this.openRead(m.path);
			} else if (e.key === " ") {
				e.preventDefault();
				this.selectCard(m.path);
			} else if (k === "s") {
				e.preventDefault();
				void this.later(m.path);
			} else if (k === "x") {
				e.preventDefault();
				this.mute(m.path);
			}
		});
	}

	private actBtn(
		wrap: HTMLElement,
		label: string,
		icon: string,
		primary: boolean,
		onClick: () => void,
	): void {
		const b = wrap.createEl("button", {
			cls: "vc-ch-act" + (primary ? " is-primary" : ""),
			attr: { "aria-label": label, title: label },
		});
		const i = b.createSpan({ cls: "vc-ch-act-ico" });
		setIcon(i, icon);
		b.createSpan({ cls: "vc-ch-act-label", text: label });
		b.addEventListener("click", (e) => {
			e.stopPropagation();
			onClick();
		});
	}

	/** 选中一条：宽屏在右侧预览，窄屏开预览弹窗。 */
	/** 打开预览记一次（按路径跨频道合并）；只是重绘预览不重复计数。 */
	private recordPeek(path: string): void {
		const counts = this.plugin.settings.channelPeekCounts ?? {};
		counts[path] = (counts[path] ?? 0) + 1;
		this.plugin.settings.channelPeekCounts = counts;
		void this.plugin.saveSettings();
	}

	private selectCard(path: string): void {
		if (this.peekPath !== path) this.recordPeek(path);
		this.peekPath = path;
		this.rootEl
			?.querySelectorAll(".vc-ch-card.is-selected")
			.forEach((el) => el.classList.remove("is-selected"));
		this.rootEl
			?.querySelector<HTMLElement>(`.vc-ch-card[data-path="${CSS.escape(path)}"]`)
			?.classList.add("is-selected");
		if (this.isWidePeek()) this.renderPeek();
		else this.openPeekModal(path);
	}

	// ── 右侧预览 ────────────────────────────────────────────────────

	private renderPeek(): void {
		const el = this.peekEl;
		if (!el) return;
		el.empty();
		const path = this.peekPath;
		const meta = path ? this.metas.find((m) => m.path === path) : undefined;
		if (!path || !meta) {
			const empty = el.createDiv({ cls: "vc-ch-peek-empty" });
			empty.createDiv({ cls: "vc-ch-peek-empty-title", text: "预览" });
			empty.createDiv({
				cls: "vc-ch-peek-empty-sub",
				text: "点左边任意一条，在这里先读正文再决定要不要细读。",
			});
			return;
		}

		const head = el.createDiv({ cls: "vc-ch-peek-head" });
		head.createDiv({ cls: "vc-ch-peek-title", text: baseName(path) });
		const metaRow = head.createDiv({ cls: "vc-ch-peek-meta" });
		metaRow.createSpan({ text: relTime(meta.mtime) });
		metaRow.createSpan({ text: meta.status || "未读" });
		const peekCount = this.plugin.settings.channelPeekCounts?.[path] ?? 0;
		if (peekCount > 0) metaRow.createSpan({ text: `预览 ${peekCount} 次` });
		if (meta.rating > 0) metaRow.createSpan({ text: `评分 ${meta.rating}` });
		if (meta.plan) metaRow.createSpan({ text: `计划 ${meta.plan}` });
		const tags = meta.tags
			.filter((t) => t.trim())
			.slice(0, 4)
			.map((t) => this.tagLabel(t));
		if (tags.length) metaRow.createSpan({ text: tags.join(" · ") });

		const acts = head.createDiv({ cls: "vc-ch-peek-acts" });
		this.actBtn(acts, "打开细读", "book-open", true, () => void this.openRead(path));
		this.actBtn(acts, "稍后", "clock", false, () => void this.later(path));
		this.actBtn(acts, "不再推荐", "eye-off", false, () => this.mute(path));
		const close = acts.createEl("button", {
			cls: "vc-ch-act is-icon",
			attr: { "aria-label": "收起预览", title: "收起预览" },
		});
		setIcon(close, "x");
		close.title = "收起预览";
		close.addEventListener("click", () => {
			this.peekPath = null;
			this.render();
		});

		const body = el.createDiv({ cls: "vc-ch-peek-body" });
		body.createDiv({ cls: "vc-ch-peek-loading", text: "正在读取正文…" });
		void this.paintPeek(path, body);
	}

	private async paintPeek(path: string, body: HTMLElement): Promise<void> {
		const seq = ++this.peekSeq;
		let raw = this.peekCache.get(path);
		if (raw === undefined) {
			const file = this.fileOf(path);
			if (!file) {
				body.setText("这篇笔记已经不在了");
				return;
			}
			try {
				raw = await this.app.vault.cachedRead(file);
			} catch {
				raw = "";
			}
			this.peekCache.set(path, raw);
		}
		if (this.closed || seq !== this.peekSeq) return;
		body.empty();
		this.peekComp?.unload();
		this.peekComp = new Component();
		await paintMarkdown(this.app, path, raw, body, this.peekComp);
	}

	private openPeekModal(path: string): void {
		const meta = this.metas.find((m) => m.path === path);
		if (!meta) return;
		const modal = new ChannelPeekModal(this.app, {
			path,
			meta,
			tagLabel: (t) => this.tagLabel(t),
			onOpen: () => {
				modal.close();
				void this.openRead(path);
			},
			onLater: () => {
				modal.close();
				void this.later(path);
			},
			onMute: () => {
				modal.close();
				this.mute(path);
			},
		});
		modal.open();
	}

	private setSort(sort: ChannelSort): void {
		const def = this.activeChannel();
		if (!def) return;
		def.sort = sort;
		if (def.source === "custom") {
			const list = this.plugin.settings.channels ?? [];
			const idx = list.findIndex((c) => c.id === def.id);
			if (idx >= 0) list[idx] = { ...list[idx], sort };
			this.plugin.settings.channels = list;
		} else {
			// 派生的频道每次重建，排序偏好单独存（否则切回来就丢）
			const prefs = this.plugin.settings.channelPrefs ?? {};
			prefs[def.id] = { ...(prefs[def.id] ?? {}), sort };
			this.plugin.settings.channelPrefs = prefs;
		}
		void this.plugin.saveSettings();
		this.shown = this.currentBatch();
		this.rebuild();
		this.render();
	}

	// ── 三种结局 ────────────────────────────────────────────────────

	private fileOf(path: string): TFile | null {
		const f = this.app.vault.getAbstractFileByPath(path);
		return f instanceof TFile ? f : null;
	}

	private async openRead(path: string): Promise<void> {
		const file = this.fileOf(path);
		if (!file) {
			new Notice("这篇笔记已经不在了");
			return;
		}
		// 点开 ≠ 读完：只有"未读"才记在读，已读绝不清除（否则阅读统计/画像全失真）。
		try {
			if (getReadingStatus(this.app, file) === "未读") {
				await setReadingStatus(this.app, file, "在读", { notifyOnFail: false });
			}
		} catch (e) {
			console.warn("[vault-changelog] 频道：标记在读失败", e);
		}
		await this.app.workspace.getLeaf(false).openFile(file);
	}

	private async later(path: string): Promise<void> {
		const file = this.fileOf(path);
		if (!file) {
			new Notice("这篇笔记已经不在了");
			return;
		}
		const d = new Date();
		d.setDate(d.getDate() + 7);
		const plan = dateKey(d);
		try {
			await this.app.fileManager.processFrontMatter(file, (fm) => {
				// 只写这一个键：不碰阅读状态、不碰标签
				(fm as Record<string, unknown>)["计划日期"] = plan;
			});
		} catch (e) {
			new Notice(`推迟失败：${e instanceof Error ? e.message : String(e)}`);
			return;
		}
		this.hideFromFeed(this.activeId, path);
		new Notice(`已推迟到 ${plan}（任务中心会提醒）`);
		this.afterCardResolved();
	}

	private mute(path: string): void {
		const id = this.activeId;
		if (!id) return;
		// 先整表清过期（否则这张表只增不减），再写入当前频道
		const map = pruneMutes(this.plugin.settings.channelMuted ?? {}, Date.now());
		// addMute 同时负责"同路径覆盖 + 清掉过期项"
		map[id] = addMute(map[id], path, Date.now());
		this.plugin.settings.channelMuted = map;
		void this.plugin.saveSettings();
		this.hideFromFeed(id, path);
		new Notice(`这个频道里 ${MUTE_DAYS} 天不再推荐（阅读状态与标签未改动）`);
		this.afterCardResolved();
	}

	private hideFromFeed(channelId: string, path: string): void {
		let set = this.sessionHidden.get(channelId);
		if (!set) {
			set = new Set<string>();
			this.sessionHidden.set(channelId, set);
		}
		set.add(path);
		if (this.peekPath === path) this.peekPath = null;
		const feed = this.feeds.get(channelId);
		if (feed) this.feeds.set(channelId, feed.filter((m) => m.path !== path));
	}

	private afterCardResolved(): void {
		if (this.isSinglePane() && this.navOpen) this.navOpen = false;
		this.render();
	}

	// ── 懒摘要 / 键盘 ───────────────────────────────────────────────

	private async loadSummaries(): Promise<void> {
		const seq = this.renderSeq;
		const page = visibleSlice(this.activeFeed(), this.shown);
		for (const m of page.items) {
			if (this.summaryCache.has(m.path) || this.summarizing.has(m.path)) continue;
			if (this.closed || seq !== this.renderSeq) return;
			const file = this.fileOf(m.path);
			if (!file) {
				this.summaryCache.set(m.path, "");
				continue;
			}
			this.summarizing.add(m.path);
			try {
				const raw = await this.app.vault.cachedRead(file);
				if (this.closed || seq !== this.renderSeq) return;
				this.summaryCache.set(m.path, excerptOf(raw));
			} catch {
				this.summaryCache.set(m.path, "");
			} finally {
				this.summarizing.delete(m.path);
			}
			const el = this.rootEl?.querySelector<HTMLElement>(
				`.vc-ch-card-excerpt[data-excerpt-path="${CSS.escape(m.path)}"]`,
			);
			if (el) el.setText(this.summaryCache.get(m.path) || "（这篇还没有正文）");
		}
	}

	/** J/K 上下、Enter 打开、S 稍后、X 不再推荐；输入框内不拦截。 */
	private onKeyDown(e: KeyboardEvent): void {
		const t = e.target as HTMLElement | null;
		if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT")) return;
		if (e.key === "Escape" && this.navOpen) {
			this.navOpen = false;
			this.render();
			return;
		}
		const cards = Array.from(this.contentEl.querySelectorAll<HTMLElement>(".vc-ch-card"));
		if (!cards.length) return;
		const idx = cards.indexOf(document.activeElement as HTMLElement);
		const key = e.key.toLowerCase();
		if (key === "j" || e.key === "ArrowDown") {
			e.preventDefault();
			const next = idx < 0 ? 0 : Math.min(idx + 1, cards.length - 1);
			cards[next]?.focus();
			cards[next]?.scrollIntoView({ block: "nearest" });
		} else if (key === "k" || e.key === "ArrowUp") {
			e.preventDefault();
			const prev = idx <= 0 ? 0 : idx - 1;
			cards[prev]?.focus();
			cards[prev]?.scrollIntoView({ block: "nearest" });
		}
	}

	// ── 定义面板 ────────────────────────────────────────────────────

	private openEditor(base?: ChannelDef): void {
		const modal = new ChannelEditModal(this.plugin, {
			base,
			derived: this.derived.filter((d) => d.count > 0),
			countOf: (chips) => this.countMatches(chips),
			onSave: (def) => {
				// 「从领域派生」且没改过条件 → 不复制一份自建频道，直接选中那个派生频道。
				if (def.source === "domain" && def.domain) {
					const hit = this.derived.find((d) => d.def.name === def.domain?.name);
					if (hit) {
						this.selectChannel(hit.def.id);
						return;
					}
				}
				const list = (this.plugin.settings.channels ?? []).filter((c) => c.id !== def.id);
				list.push(def);
				this.plugin.settings.channels = list;
				void this.plugin.saveSettings();
				this.activeId = def.id;
				this.plugin.settings.channelLastId = def.id;
				this.rebuild();
				this.render();
			},
			// 派生频道不落盘，"删除"对它是无意义动作 → 只有自建才给
			onDelete: base && base.source === "custom"
				? () => {
						const list = (this.plugin.settings.channels ?? []).filter((c) => c.id !== base.id);
						this.plugin.settings.channels = list;
						void this.plugin.saveSettings();
						if (this.activeId === base.id) this.activeId = "";
						this.rebuild();
						this.render();
				  }
				: undefined,
		});
		modal.open();
	}

	/** 定义面板的"当前符合 N 篇"：只在需要时建带属性的元数据。 */
	private countMatches(chips: FilterChip[]): number {
		if (!chips.length) return this.metas.length;
		const files = this.app.vault.getMarkdownFiles();
		const keys = collectPropKeys(chips);
		const now = Date.now();
		let n = 0;
		for (const f of files) {
			if (passesFilters(chips, buildDocMeta(this.app, f, now, keys))) n++;
		}
		return n;
	}

	// ── 对外：命令 ──────────────────────────────────────────────────

	/** 下一个 / 上一个频道（命令用）。 */
	cycleChannel(dir: 1 | -1): void {
		if (!this.channels.length) return;
		const idx = this.channels.findIndex((c) => c.id === this.activeId);
		const next = (idx + dir + this.channels.length) % this.channels.length;
		this.selectChannel(this.channels[next].id);
	}
}

// ─────────────────────────────────────────────────────────────────
// 正文预览（侧栏与弹窗共用）
// ─────────────────────────────────────────────────────────────────

/** 渲染预览正文：失败退回纯文本，绝不让预览区空白。 */
async function paintMarkdown(
	app: App,
	path: string,
	raw: string,
	body: HTMLElement,
	comp: Component,
): Promise<void> {
	const { text, clipped } = clipMarkdown(raw, 3200);
	const md = body.createDiv({ cls: "vc-ch-peek-md markdown-rendered" });
	try {
		await MarkdownRenderer.render(app, text, md, path, comp);
	} catch {
		md.setText(text);
	}
	if (clipped) {
		body.createDiv({ cls: "vc-ch-peek-more", text: "预览已截断 · 打开全文看完整内容" });
	}
}

interface PeekModalOptions {
	path: string;
	meta: DocMeta;
	tagLabel: (tag: string) => string;
	onOpen: () => void;
	onLater: () => void;
	onMute: () => void;
}

/** 窄屏预览：先在弹窗里读正文，再决定打开 / 稍后 / 不再推荐。 */
class ChannelPeekModal extends ModalShell {
	private opts: PeekModalOptions;
	private comp: Component | null = null;

	constructor(app: App, opts: PeekModalOptions) {
		super(app);
		this.opts = opts;
	}

	onOpen(): void {
		// P9（2026-12-05）：收进外壳。三个决策从正文顶端挪到底栏 —— 先读正文再决定；
		// 「打开细读」是主行动（mod-cta），「稍后 / 不再推荐」保持次要。
		this.contentEl.addClass("vc-ch-peek-modal");
		const body = this.buildShell(baseName(this.opts.path), "book-open", { size: "md" });
		body.addClass("vc-ch-peek-body");
		body.style.overflowY = "auto";

		const metaRow = body.createDiv({ cls: "vc-ch-peek-meta" });
		metaRow.createSpan({ text: relTime(this.opts.meta.mtime) });
		metaRow.createSpan({ text: this.opts.meta.status || "未读" });
		if (this.opts.meta.rating > 0) metaRow.createSpan({ text: `评分 ${this.opts.meta.rating}` });
		const tags = this.opts.meta.tags
			.filter((x) => x.trim())
			.slice(0, 4)
			.map((x) => this.opts.tagLabel(x));
		if (tags.length) metaRow.createSpan({ text: tags.join(" · ") });

		const content = body.createDiv({ cls: "vc-ch-peek-content" });
		content.createDiv({ cls: "vc-ch-peek-loading", text: "正在读取正文…" });
		void this.paint(content);

		const mk = (label: string, icon: string, primary: boolean, fn: () => void): void => {
			const btn = this.footEl.createEl("button", {
				cls: "vc-ch-act" + (primary ? " is-primary mod-cta" : ""),
				attr: { "aria-label": label, title: label },
			});
			const i = btn.createSpan({ cls: "vc-ch-act-ico" });
			setIcon(i, icon);
			btn.createSpan({ cls: "vc-ch-act-label", text: label });
			btn.addEventListener("click", fn);
		};
		const spacer = this.footEl.createDiv({ cls: "vc-ch-peek-fill" });
		spacer.style.flex = "1";
		mk("稍后", "clock", false, this.opts.onLater);
		mk("不再推荐", "eye-off", false, this.opts.onMute);
		mk("打开细读", "book-open", true, this.opts.onOpen);
	}

	private async paint(body: HTMLElement): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(this.opts.path);
		if (!(file instanceof TFile)) {
			body.setText("这篇笔记已经不在了");
			return;
		}
		let raw = "";
		try {
			raw = await this.app.vault.cachedRead(file);
		} catch {
			raw = "";
		}
		body.empty();
		this.comp?.unload();
		this.comp = new Component();
		await paintMarkdown(this.app, this.opts.path, raw, body, this.comp);
	}

	onClose(): void {
		this.comp?.unload();
		this.comp = null;
		this.contentEl.empty();
	}
}

// 频道定义面板
// ─────────────────────────────────────────────────────────────────

interface EditorOptions {
	base?: ChannelDef;
	derived: DerivedChannel[];
	countOf: (chips: FilterChip[]) => number;
	onSave: (def: ChannelDef) => void;
	onDelete?: () => void;
}

class ChannelEditModal extends ModalShell {
	private plugin: VaultChangelog;
	private opts: EditorOptions;

	private name: string;
	private source: "domain" | "custom";
	private chips: FilterChip[];
	private editingId: string;
	private domainPick: string;
	private countEl: HTMLElement | null = null;
	private countTimer = 0;

	constructor(plugin: VaultChangelog, opts: EditorOptions) {
		super(plugin.app);
		this.plugin = plugin;
		this.opts = opts;
		const base = opts.base;
		this.name = base?.name ?? "";
		this.source = base?.source === "domain" ? "domain" : "custom";
		this.chips = base ? base.chips.map((c) => ({ ...c })) : [];
		this.editingId = base?.source === "custom" ? base.id : "";
		this.domainPick = base?.domain?.name ?? opts.derived[0]?.def.name ?? "";
	}

	onOpen(): void {
		// P9（2026-12-05）：收进外壳 —— 名称 / 来源 / 条件在正文，实时统计与三个出口在底栏。
		// 原来是裸 Modal + 自带 foot，重渲染时靠 onOpen() 重跑整页（会把内容重画一遍）。
		this.contentEl.addClass("vc-ch-modal");
		const body = this.buildShell(this.opts.base ? "编辑频道" : "新建频道", "sliders-horizontal", { size: "md" });

		this.countEl = this.footEl.createDiv({ cls: "vc-ch-mcount", text: "…" });
		const fill = this.footEl.createDiv({ cls: "vc-ch-mfill" });
		fill.style.flex = "1";
		if (this.opts.onDelete) {
			const del = this.footEl.createEl("button", { cls: "vc-ch-mbtn is-danger", text: "删除频道" });
			del.addEventListener("click", () => {
				this.opts.onDelete?.();
				this.close();
			});
		}
		const cancel = this.footEl.createEl("button", { cls: "vc-ch-mbtn", text: "取消" });
		cancel.addEventListener("click", () => this.close());
		const save = this.footEl.createEl("button", { cls: "vc-ch-mbtn is-primary", text: "保存为频道" });
		save.addEventListener("click", () => this.save());

		this.renderAll(body);
	}

	/** 重画正文（名称 / 来源 / 条件区）。壳与底栏只建一次。 */
	private renderAll(body: HTMLElement): void {
		body.empty();

		// 名称
		const nameRow = body.createDiv({ cls: "vc-ch-mrow" });
		nameRow.createDiv({ cls: "vc-ch-mlabel", text: "名称" });
		const nameInput = nameRow.createEl("input", { cls: "vc-ch-minput", type: "text" });
		nameInput.value = this.name;
		nameInput.placeholder = "例如：待读文献";
		nameInput.addEventListener("input", () => {
			this.name = nameInput.value;
		});

		// 来源
		const srcWrap = body.createDiv({ cls: "vc-ch-msrc" });
		const mkSrc = (value: "domain" | "custom", title: string, sub: string): void => {
			const b = srcWrap.createDiv({ cls: "vc-ch-msrc-card" + (this.source === value ? " is-active" : "") });
			b.setAttribute("role", "button");
			b.tabIndex = 0;
			b.createDiv({ cls: "vc-ch-msrc-title", text: title });
			b.createDiv({ cls: "vc-ch-msrc-sub", text: sub });
			const pick = (): void => {
				this.source = value;
				if (value === "domain" && this.domainPick) {
					const d = this.opts.derived.find((x) => x.def.name === this.domainPick);
					if (d) {
						this.chips = d.def.chips.map((c) => ({ ...c }));
						if (!this.name) this.name = d.def.name;
						nameInput.value = this.name;
					}
				}
				this.rerenderBody();
			};
			b.addEventListener("click", pick);
			b.addEventListener("keydown", (e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					pick();
				}
			});
		};
		mkSrc("domain", "从领域派生", "选一个领域，自动生成条件；标签变了会自动跟上");
		mkSrc("custom", "自由组合", "任意属性 + 判断方式 + 值，可跨属性混搭");

		const zone = body.createDiv({ cls: "vc-ch-mbody" });
		this.renderBody(zone);
	}

	private rerenderBody(): void {
		this.renderAll(this.bodyEl);
	}
	private renderBody(body: HTMLElement): void {
		body.empty();

		if (this.source === "domain") {
			const row = body.createDiv({ cls: "vc-ch-mrow" });
			row.createDiv({ cls: "vc-ch-mlabel", text: "领域" });
			const sel = row.createEl("select", { cls: "vc-ch-mselect" }) as HTMLSelectElement;
			for (const d of this.opts.derived) {
				const opt = sel.createEl("option", { value: d.def.name, text: `${d.def.name}（${d.count} 篇）` });
				opt.selected = d.def.name === this.domainPick;
			}
			sel.addEventListener("change", () => {
				this.domainPick = sel.value;
				const d = this.opts.derived.find((x) => x.def.name === this.domainPick);
				if (d) {
					this.chips = d.def.chips.map((c) => ({ ...c }));
					if (!this.name) this.name = d.def.name;
				}
				this.scheduleCount();
			});
			const hint = body.createDiv({ cls: "vc-ch-mhint" });
			hint.setText("下面是自动填好的条件，可以直接改；改过之后就按自建频道保存。");
		}

		const list = body.createDiv({ cls: "vc-ch-mchips" });
		this.chips.forEach((chip, i) => this.renderChipRow(list, chip, i));
		const add = body.createEl("button", { cls: "vc-ch-madd", text: "＋ 添加条件" });
		add.addEventListener("click", () => {
			this.source = "custom";
			this.chips.push({ id: `c${Date.now().toString(36)}${this.chips.length}`, kind: "tag", value: "" });
			this.rerenderBody();
			this.scheduleCount();
		});

		this.scheduleCount();
	}

	private renderChipRow(list: HTMLElement, chip: FilterChip, index: number): void {
		const row = list.createDiv({ cls: "vc-ch-mchip" });
		row.dataset.index = String(index);

		const kind = row.createEl("select", { cls: "vc-ch-mselect is-kind" }) as HTMLSelectElement;
		for (const k of KIND_OPTIONS) {
			const o = kind.createEl("option", { value: k.value, text: k.label });
			o.selected = chip.kind === k.value;
		}
		kind.addEventListener("change", () => {
			this.source = "custom";
			const next = kind.value as FilterKind;
			chip.kind = next;
			if (next === "prop") {
				chip.propKey = chip.propKey ?? "";
				chip.propOp = chip.propOp ?? "contains";
			}
			chip.value = "";
			this.rerenderBody();
		});

		if (chip.kind === "prop") {
			const key = row.createEl("input", { cls: "vc-ch-minput is-key", type: "text" });
			key.placeholder = "属性名";
			key.value = chip.propKey ?? "";
			key.addEventListener("input", () => {
				this.source = "custom";
				chip.propKey = key.value;
				this.scheduleCount();
			});
			const op = row.createEl("select", { cls: "vc-ch-mselect is-op" }) as HTMLSelectElement;
			for (const o of PROP_OPS) {
				const opt = op.createEl("option", { value: o, text: PROP_OP_LABEL[o] });
				opt.selected = (chip.propOp ?? "contains") === o;
			}
			op.addEventListener("change", () => {
				this.source = "custom";
				chip.propOp = op.value as PropOp;
				this.rerenderBody();
			});
			if (chip.propOp !== "empty" && chip.propOp !== "notEmpty") {
				const val = row.createEl("input", { cls: "vc-ch-minput is-val", type: "text" });
				val.placeholder = chip.propOp === "anyOf" ? "值1|值2" : "值 / >=4 / 1~6 / 日期";
				val.value = chip.value;
				val.addEventListener("input", () => {
					this.source = "custom";
					chip.value = val.value;
					this.scheduleCount();
				});
			}
		} else if (chip.kind === "status") {
			const sel = row.createEl("select", { cls: "vc-ch-mselect is-val" }) as HTMLSelectElement;
			for (const s of ["未读", "在读", "已读"]) {
				const o = sel.createEl("option", { value: s, text: s });
				o.selected = chip.value === s;
			}
			sel.addEventListener("change", () => {
				this.source = "custom";
				chip.value = sel.value;
				this.scheduleCount();
			});
		} else {
			const val = row.createEl("input", { cls: "vc-ch-minput is-val", type: "text" });
			val.placeholder =
				chip.kind === "rating" || chip.kind === "progress" ? ">=4 / 1~6" : "值或子串";
			val.value = chip.value;
			val.addEventListener("input", () => {
				this.source = "custom";
				chip.value = val.value;
				this.scheduleCount();
			});
		}

		const negLabel = chip.negate ? "取消排除" : "排除（不满足的才要）";
		const neg = row.createEl("button", {
			cls: "vc-ch-micon" + (chip.negate ? " is-active" : ""),
			attr: { "aria-label": negLabel, title: negLabel },
		});
		setIcon(neg, "ban");
		neg.addEventListener("click", () => {
			this.source = "custom";
			chip.negate = !chip.negate;
			this.rerenderBody();
		});

		const del = row.createEl("button", {
			cls: "vc-ch-micon",
			attr: { "aria-label": "删除这一条", title: "删除这一条" },
		});
		setIcon(del, "trash-2");
		del.title = "删除这一条";
		del.addEventListener("click", () => {
			this.source = "custom";
			this.chips.splice(index, 1);
			this.rerenderBody();
		});
	}

	private scheduleCount(): void {
		if (!this.countEl) return;
		this.countEl.setText("正在统计…");
		if (this.countTimer) window.clearTimeout(this.countTimer);
		this.countTimer = window.setTimeout(() => {
			this.countTimer = 0;
			if (this.chips.some((c) => (c.kind === "prop" ? !c.propKey?.trim() : !c.value?.trim()) && c.propOp !== "empty" && c.propOp !== "notEmpty")) {
				this.countEl?.setText("还有条件没填完");
				return;
			}
			const n = this.opts.countOf(this.cleanChips());
			this.countEl?.setText(`当前符合 ${n} 篇 · 判定在读盘前完成`);
		}, 300);
	}

	private cleanChips(): FilterChip[] {
		return this.chips
			.filter((c) => (c.kind === "prop" ? !!c.propKey?.trim() : c.kind === "idle" || c.kind === "overdue" || !!c.value?.trim()))
			.map((c) => {
				const copy: FilterChip = { ...c };
				if (copy.kind !== "prop") {
					delete copy.propKey;
					delete copy.propOp;
				}
				if (copy.kind !== "idle" && copy.kind !== "overdue") return copy;
				copy.value = "";
				return copy;
			});
	}

	private save(): void {
		const name = this.name.trim() || (this.source === "domain" ? this.domainPick : "");
		if (!name) {
			new Notice("先给频道起个名字");
			return;
		}
		const chips = this.cleanChips();
		if (!chips.length) {
			new Notice("至少加一个条件（领域派生请选一个领域）");
			return;
		}
		const domain = this.source === "domain" ? this.opts.derived.find((d) => d.def.name === this.domainPick)?.def.domain : undefined;
		const def: ChannelDef = {
			id: this.editingId || `custom:${Date.now().toString(36)}`,
			name,
			source: this.source,
			domain,
			chips,
			sort: this.opts.base?.sort ?? "recent",
			batchSize: this.opts.base?.batchSize ?? PAGE,
		};
		this.opts.onSave(def);
		this.close();
	}
}


