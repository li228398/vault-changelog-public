// 右侧边栏视图：未完成笔记。
// 顶部数据卡片（总笔记/已达标/未达标/平均进度/待补字数/已排除）+ 下方未完成笔记列表，
// 支持按文件夹/标签排除、本地忽略、筛选/排序/搜索、点击跳转、精确重算字数。
//
// 视觉策略遵循 R10/R13：视觉/定位属性用 vis()（!important 兜底），布局属性用 lay()（不加 !important，
// 避免阻断移动端 @media 覆写）。

import {
	ItemView,
	WorkspaceLeaf,
	TFile,
	TFolder,
	App,
	Modal,
	Menu,
	Platform,
	setIcon,
	Notice,
	debounce,
} from "obsidian";
import { setPinnedGroup } from "../core/note-group";
import { isEmptyNote, isDeprecatedFrontmatter } from "../core/note-cleanup";
import { buildHeaderCard } from "../ui/header-card";
import { longPress } from "../ui/long-press";
import type VaultChangelog from "../main";
import { getNoteTags, getNoteWordCount } from "../reading-status";
import { errorBanner } from "../ui/dom";
import { logError } from "../ui/error-log-panel";
import { DEFAULT_SETTINGS, type IncompleteNotesSettings, type NoteGroup } from "../settings";
import { FolderInputSuggest } from "../ui/folder-suggest";
import { GroupPickModal, NoteGroupManagerModal, groupRuleText } from "../ui/note-group-modal";
import { TagInputSuggest } from "../ui/tag-suggest";
import { openMoreMenu } from "../ui/more-menu";

export const INCOMPLETE_VIEW_TYPE = "vault-changelog-incomplete-notes";

// ── 内联样式助手 ──
//
// 重要：CSSStyleDeclaration.setProperty 只接受 **CSS 属性名（kebab-case）**，
// 传入驼峰名会被静默忽略（实测 `setProperty("flexDirection","column")` 后 cssText 为空，
// 而 `setProperty("flex-direction","column")` 才生效）。本文件调用点大量使用驼峰写法
// （flexDirection / borderRadius / gridTemplateColumns / fontSize …），若不转换则样式
// 整体失效：曾导致 flex-direction:column 失效 → 各区块被横向挤压、grid 列定义失效 →
// 统计卡片塌缩成窄条。故此处统一驼峰 → kebab 转换。
function toKebab(key: string): string {
	return key.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
}
function vis(el: HTMLElement, props: Record<string, string>): void {
	for (const k in props) el.style.setProperty(toKebab(k), props[k], "important");
}
function lay(el: HTMLElement, props: Record<string, string>): void {
	for (const k in props) el.style.setProperty(toKebab(k), props[k]);
}

const CJK = /[㐀-鿿豈-﫿぀-ヿ]/g;
const LAT = /[A-Za-z0-9]+/g;

/**
 * 触屏设备（含平板与触屏笔记本）：**没有右键**，用长按代替
 * （与 Obsidian 移动端「长按文件夹 = 重命名」同一套路）。
 * 用 `pointer: coarse` 而不只用 Platform.isMobile，才能覆盖平板与触屏笔记本。
 */
const TOUCH =
	Platform.isMobile ||
	(typeof window !== "undefined" && !!window.matchMedia?.("(pointer: coarse)").matches);

/** 「近 N 天达标」窗口天数（数据卡「近30天达标」与筛选「近30天达标」共用）。 */
const RECENT_DONE_DAYS = 30;
/**
 * 近期达标：正文字数已达目标，且笔记近 RECENT_DONE_DAYS 天内被修改过。
 * 说明：没有任何历史台账记录「某篇笔记何时第一次达标」，故用 mtime（最后修改时间）
 * 作为「最近还在推进」的可靠代理——已达标却长期未动的笔记不计入，正符合「最近达标」语义。
 */
function isRecentDone(s: NoteStat, target: number): boolean {
	return s.words >= target && Date.now() - s.file.stat.mtime <= RECENT_DONE_DAYS * 86400000;
}

/** 精确字数：剥离 frontmatter / 代码块 / 行内代码 / 图片后，按 CJK 字 + 英文词/数字计数。 */
async function countBodyWords(app: App, file: TFile): Promise<number> {
	let raw = "";
	try {
		raw = await app.vault.cachedRead(file);
	} catch {
		return 0;
	}
	let body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
	body = body.replace(/```[\s\S]*?```/g, " ");
	body = body.replace(/`[^`]*`/g, " ");
	body = body.replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
	const cjk = (body.match(CJK) || []).length;
	const lat = (body.match(LAT) || []).length;
	return cjk + lat;
}

interface NoteStat {
	file: TFile;
	words: number;
	tags: string[];
	excluded: boolean;
	excludeReason: string;
	ignored: boolean;
	/** frontmatter 标了「待废弃 / 废弃 / 待删除」（任意属性名，见 core/note-cleanup）。 */
	deprecated: boolean;
	/** 空文件：0 字节或无正文（与仪表盘「空文件」同口径）。 */
	empty: boolean;
}

interface Summary {
	total: number;
	done: number;
	recentDone: number;
	incomplete: number;
	excluded: number;
	ignored: number;
	avgProgress: number;
	pendingWords: number;
}

type FilterKey = "incomplete" | "recent" | "all" | "done" | "excluded" | "ignored";
type SortKey = "progress-asc" | "progress-desc" | "words-desc" | "path-asc";

/** 未命中任何分组时的桶 id（展示为「未分组」，始终排在最后）。 */
export const UNGROUPED_ID = "__ungrouped__";

/**
 * 两个「清理」专题分区的 id（2026-11-01 用户新增诉求）。
 * 它们**不是**自定义分组：不受筛选影响、永远排在列表最前，默认折叠（侧栏高度要留给写作）。
 */
export const SECTION_DEPRECATED = "__deprecated__";
export const SECTION_EMPTY_FILES = "__empty_files__";

/** 标签「含子」匹配口径（与标签树一致）：ft === t || ft.startsWith(t + "/") */
function tagHit(tags: string[], t: string): boolean {
	return tags.some((ft) => ft === t || ft.startsWith(t + "/"));
}

/** 一篇笔记是否命中某组规则（纯函数，便于单测）。 */
export function matchesGroup(
	s: { file: { path: string; basename: string }; tags: string[] },
	g: NoteGroup,
): boolean {
	for (const raw of g.tags ?? []) {
		const t = String(raw).replace(/^#/, "").trim();
		if (t && tagHit(s.tags, t)) return true;
	}
	for (const raw of g.folders ?? []) {
		const f = String(raw).trim();
		if (f && (s.file.path === f || s.file.path.startsWith(f + "/"))) return true;
	}
	for (const raw of g.keywords ?? []) {
		const k = String(raw).trim();
		if (k && (s.file.basename.includes(k) || s.file.path.includes(k))) return true;
	}
	return false;
}

/**
 * 归组：手动固定 > 规则（按 order 升序取**首个**命中）> 未分组。
 * **一篇只归一组**，保证分组视图的总数与平铺完全一致（便于对账，切分组不改统计数字）。
 */
export function groupOf(
	s: { file: { path: string; basename: string }; tags: string[] },
	groups: NoteGroup[],
	pinned: Record<string, string>,
): string {
	const pin = pinned?.[s.file.path];
	if (pin && groups.some((g) => g.id === pin)) return pin;
	const ordered = [...groups].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
	for (const g of ordered) if (matchesGroup(s, g)) return g.id;
	return UNGROUPED_ID;
}

export class IncompleteNotesView extends ItemView {
	plugin: VaultChangelog;
	private filter: FilterKey = "incomplete";
	private sort: SortKey = "progress-asc";
	private query = "";
	/** 平铺 / 分组（实例级，跨重渲染保留；与标签树的 focusMode 同理） */
	private viewMode: "flat" | "group" = "flat";
	/**
	 * 头部卡是否收起：由 renderDom 从落盘设置同步（settings.incompleteNotes.headerCollapsed，
	 * 兼容旧的 cardsCollapsed）。收起后只剩标题一行，指标胶囊与筛选条一起让位。
	 */
	private headerCollapsed = false;
	private collapsedGroups = new Set<string>();
	/**
	 * 「清理」专题分区的**展开**集合（默认折叠，故记展开而不是记折叠 —— 反过来的话
	 * 一进来就得把所有分区 id 预填进集合，容易和自定义分组的折叠状态混在一起）。
	 */
	private expandedSections = new Set<string>();
	/** 正在被拖拽的笔记路径（拖拽归组用，落点据此判断要不要接受）。 */
	private draggingPath: string | null = null;
	/** 拖拽结束时刻：浏览器随后补发的 click 不能被当成"打开笔记"。 */
	private dragEndedAt = 0;
	private stats: NoteStat[] = [];
	private summary: Summary = {
		total: 0, done: 0, recentDone: 0, incomplete: 0, excluded: 0, ignored: 0, avgProgress: 0, pendingWords: 0,
	};
	private useExact = false;
	/** 字数缓存：按「路径 + mtime + 是否精确」命中，避免任意一篇笔记变动就全库重算（精确模式会读正文，开销最大，收益最高）。 */
	private wordCache = new Map<string, { mtime: number; words: number; exact: boolean }>();
	/** 待增量重算的文件路径（由 metadataCache 'changed' 入队），800ms 防抖后只重算这些文件，不再全库扫描。 */
	private pendingChangedPaths = new Set<string>();
	private scheduleRefreshDebounced = debounce(() => this.render(true, true), 800);
	/** 结构变动（删除/重命名）必须全量重算，否则旧条目会残留。 */
	private scheduleFull = debounce(() => this.render(true, false), 800);
	private closed = false;
	private isRendering = false;
	private pendingRender = false;

	constructor(leaf: WorkspaceLeaf, plugin: VaultChangelog) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return INCOMPLETE_VIEW_TYPE;
	}
	getDisplayText(): string {
		return "未完成笔记";
	}
	getIcon(): string {
		return "clipboard-list";
	}

	async onOpen(): Promise<void> {
		this.closed = false;
		// 元数据变动：仅把变动文件路径入队，800ms 防抖后做单文件增量重算（不再每次全库扫描）
		this.registerEvent(
			this.app.metadataCache.on("changed", (file) => {
				if (file instanceof TFile) this.pendingChangedPaths.add(file.path);
				this.scheduleRefreshDebounced();
			}),
		);
		// 结构变动（删除/重命名）：必须全量重算，否则旧条目会残留
		this.registerEvent(this.app.vault.on("delete", () => this.scheduleFull()));
		this.registerEvent(this.app.vault.on("rename", () => this.scheduleFull()));
		await this.refresh();
	}

	async onClose(): Promise<void> {
		this.closed = true;
		this.contentEl.empty();
	}

	/** 公开刷新（设置保存后由设置页调用，或内部交互触发）。 */
	refresh(): void {
		void this.render(true);
	}

	private ensureCfg(): IncompleteNotesSettings {
		const s = this.plugin.settings;
		if (!s.incompleteNotes) {
			s.incompleteNotes = {
				targetWords: 20000, excludeFolders: [], excludeTags: [], ignoredPaths: [],
				headerCollapsed: false,
			};
			void this.plugin.saveSettings().catch(() => {});
		}
		return s.incompleteNotes;
	}

	/**
	 * 收起 / 展开**整张头部卡**（标题保持可见，指标胶囊 + 筛选工具条一起收）：写回设置后重渲染。
	 * 状态**落盘**（settings.incompleteNotes.headerCollapsed），重开视图保持用户选择——
	 * 手机侧栏空间宝贵，不该每次重开都得再点一次。
	 * 旧字段 cardsCollapsed 同步写一份：其它地方（旧配置 / 旧测试）仍可能读它。
	 */
	private async setHeaderCollapsed(collapsed: boolean): Promise<void> {
		const cfg = this.ensureCfg();
		cfg.headerCollapsed = collapsed;
		cfg.cardsCollapsed = collapsed;
		this.headerCollapsed = collapsed;
		try {
			await this.plugin.saveSettings();
		} catch (e) {
			logError(
				"[VaultChangelog] 保存头部卡收起状态失败",
				e instanceof Error ? e.message : String(e),
			);
		}
		this.renderDom();
	}

	/** 全量重算：扫描所有 Markdown 文件，重建 stats 与摘要（打开 / 设置变更 / 结构变动 / 手动刷新时调用）。 */
	private async computeFull(): Promise<void> {
		const cfg = this.ensureCfg();
		const files = this.app.vault.getMarkdownFiles();
		const stats: NoteStat[] = [];
		const liveKeys = new Set<string>();
		for (const file of files) {
			stats.push(await this.computeOne(cfg, file));
			liveKeys.add(file.path);
		}
		// 清理已删除文件的缓存，避免无限增长
		for (const k of this.wordCache.keys()) if (!liveKeys.has(k)) this.wordCache.delete(k);
		this.stats = stats;
		this.summary = summarize(stats, cfg.targetWords);
	}

	/** 单篇笔记统计：排除判定 + 标签 + 字数（字数命中「路径+mtime+精确开关」缓存则跳过昂贵的重新统计）。 */
	private async computeOne(cfg: IncompleteNotesSettings, file: TFile): Promise<NoteStat> {
		const inFolder = cfg.excludeFolders.some(
			(f) => file.path === f || file.path.startsWith(f + "/"),
		);
		const tags = getNoteTags(this.app, file);
		const hitTag = tags.some((t) => cfg.excludeTags.includes(t));
		const ignored = cfg.ignoredPaths.includes(file.path);
		const key = file.path;
		const mtime = file.stat.mtime;
		const cached = this.wordCache.get(key);
		let words: number;
		if (cached && cached.mtime === mtime && cached.exact === this.useExact) {
			words = cached.words;
		} else {
			words = this.useExact
				? await countBodyWords(this.app, file)
				: getNoteWordCount(this.app, file);
			this.wordCache.set(key, { mtime, words, exact: this.useExact });
		}
		return {
			file,
			words,
			tags,
			excluded: inFolder || hitTag,
			excludeReason: inFolder ? "排除文件夹" : hitTag ? "排除标签" : "",
			ignored,
			// 两个「清理」口径（2026-11-01）：待废弃看 frontmatter，空文件看字节/字数。
			// metadataCache 在测试桩里可能不存在 —— 防御式取值，别让整个视图挂掉。
			deprecated: isDeprecatedFrontmatter(
				(this.app.metadataCache?.getFileCache?.(file) as { frontmatter?: Record<string, unknown> } | null)
					?.frontmatter ?? null,
			),
			empty: isEmptyNote(file.stat?.size, words),
		};
	}

	/**
	 * 计算入口。
	 * - incremental=true 且有待重算路径时：只更新这些文件（含「已删除」则剔除），其余复用，避免全库扫描。
	 * - 否则全量重算（首屏 / 设置变更 / 结构变动 / 手动刷新）。
	 */
	private async compute(incremental: boolean): Promise<void> {
		const cfg = this.ensureCfg();
		if (incremental && this.pendingChangedPaths.size > 0) {
			if (this.stats.length === 0) {
				await this.computeFull();
			} else {
				const byPath = new Map<string, NoteStat>();
				for (const s of this.stats) byPath.set(s.file.path, s);
				for (const path of this.pendingChangedPaths) {
					const af = this.app.vault.getAbstractFileByPath(path);
					if (af instanceof TFile) byPath.set(path, await this.computeOne(cfg, af));
					else {
						byPath.delete(path);
						this.wordCache.delete(path);
					}
				}
				this.stats = Array.from(byPath.values());
				this.summary = summarize(this.stats, cfg.targetWords);
			}
		} else {
			await this.computeFull();
		}
		this.pendingChangedPaths.clear();
	}

	private async render(compute: boolean, incremental = false): Promise<void> {
		if (this.closed) return;
		if (this.isRendering) {
			this.pendingRender = true;
			return;
		}
		this.isRendering = true;
		try {
			if (compute) await this.compute(incremental);
			this.renderDom();
		} catch (e) {
			logError("[VaultChangelog] 未完成笔记视图渲染失败", e instanceof Error ? e.message : String(e));
			this.contentEl.empty();
			errorBanner(this.contentEl, {
				message: "未完成笔记视图出错：" + (e instanceof Error ? e.message : String(e)),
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

	private renderDom(): void {
		const cfg = this.plugin.settings.incompleteNotes ?? DEFAULT_SETTINGS.incompleteNotes;
		const target = cfg.targetWords;
		// 收起态以落盘设置为准（箭头切换后立即写回），保证「重渲染 / 重开视图」表现一致
		// 旧字段 cardsCollapsed 只当兜底：老用户上次收起了统计，升级后应保持收起而非突然弹出
		this.headerCollapsed = cfg.headerCollapsed === true || cfg.cardsCollapsed === true;
		this.contentEl.empty();
		const root = this.contentEl.createDiv();
		root.addClass("vc-inc-root");
		// 结构守卫（R10）：display / flex-direction 用 !important 锁死——侧栏容器与主题样式
		// 可能把纵向布局改写成 row，导致标题栏/统计/工具条/列表被横向挤压成一条
		// （styles.css 中无 @media 覆写这两条属性，故此内联 !important 不违反 R13）。
		vis(root, { display: "flex", flexDirection: "column" });
		lay(root, { height: "100%", overflow: "hidden", minWidth: "0" });

		// ── 头部卡（2026-11-01 用户：「头部也可以设计为卡片，作为头部卡片并且支持收起」）──
		// 原来标题 / 指标胶囊 / 筛选工具条是**三条无边界横条**，和下方列表行卡（secondary 底 + 1px 边）
		// 不是一个物种；收进一张卡后层级清楚，还能整块收起来把高度让给列表。
		// 收起态落盘（headerCollapsed，兼容旧 cardsCollapsed），重开视图保持 —— 不用每次都再点一遍。
		const isGroup = this.viewMode === "group";
		const card = buildHeaderCard(root, {
			cls: "vc-inc-headcard",
			icon: "clipboard-list",
			title: "未完成笔记",
			summary: {
				text: `未达标 ${this.summary.incomplete} · 总 ${this.summary.total}`,
				title: "「未达标」= 计入考核且正文字数低于目标的篇数；「总」= 库中全部 Markdown 笔记（含已排除 / 已忽略）",
			},
			buttons: [
				{
					icon: "pen-line",
					label: "继续最缺",
					title: "打开进度最低的未达标笔记，继续写作",
					primary: true,
					onClick: () => this.openMostNeeded(),
				},
			],
			more: [
				{
					label: isGroup ? "切到平铺视图" : "切到分组视图",
					icon: isGroup ? "layout-list" : "layout-grid",
					checked: isGroup,
					group: "view",
					onClick: () => {
						this.viewMode = isGroup ? "flat" : "group";
						this.renderDom();
					},
				},
				{
					label: "＋ 新建分组",
					icon: "folder-plus",
					group: "group",
					onClick: () => {
						// 新建分组只在分组视图里看得见成果，先切过去再开管理器
						this.viewMode = "group";
						this.renderDom();
						this.openGroupManager();
					},
				},
				{
					label: "管理分组（编辑 / 排序 / 删除）",
					icon: "sliders-horizontal",
					group: "group",
					onClick: () => this.openGroupManager(),
				},
				{
					label: "忽略的文件夹 / 标签…",
					icon: "filter-x",
					group: "misc",
					onClick: () => this.openExcludePicker(),
				},
				{
					label: "刷新",
					icon: "refresh-cw",
					group: "misc",
					onClick: () => this.refresh(),
				},
				{
					label: this.useExact ? "切回估算字数" : "精确重算字数",
					icon: this.useExact ? "calculator" : "hash",
					checked: this.useExact,
					group: "misc",
					onClick: () => {
						this.useExact = !this.useExact;
						this.refresh();
					},
				},
				{
					label: "设置…",
					icon: "settings",
					group: "misc",
					onClick: () => this.openSettings(),
				},
			],
			moreTitle: "更多：视图模式 / 分组管理 / 忽略规则 / 刷新 / 字数算法 / 设置",
			collapsed: this.headerCollapsed,
			onToggleCollapsed: (collapsed: boolean) => void this.setHeaderCollapsed(collapsed),
			buildBody: (body: HTMLElement) => {
				// ── 指标胶囊（单行，横向滚动而不换行；BX-12）──
				const cards = body.createDiv({ cls: "vc-inc-cards" });
				lay(cards, {
					display: "flex", alignItems: "center", gap: "6px",
					padding: "6px 8px", overflowX: "auto", overflowY: "hidden",
				});

				const mk = (
					num: string,
					label: string,
					color: string,
					opts: { tip: string; filter?: FilterKey; sort?: SortKey; active?: boolean },
				) => {
					const c = cards.createDiv();
					c.addClass("vc-inc-card");
					lay(c, {
						display: "inline-flex", alignItems: "baseline", gap: "4px",
						flex: "0 0 auto", padding: "2px 9px", cursor: "pointer", whiteSpace: "nowrap",
					});
					// 常态 / 选中态样式（内联 !important 优先于主题，故 hover 也必须用 JS 改内联，
					// 不能靠 CSS :hover —— 会被这里的内联 background 压掉）
					const paint = (hover: boolean): void =>
						vis(c, {
							borderRadius: "999px",
							background: hover
								? "var(--background-modifier-hover)"
								: opts.active
									? "color-mix(in srgb, var(--interactive-accent) 16%, var(--background-secondary))"
									: "var(--background-secondary)",
							border: `1px solid ${
								opts.active ? "var(--interactive-accent)" : "var(--background-modifier-border)"
							}`,
						});
					paint(false);
					c.title = opts.tip;
					const n = c.createSpan();
					n.textContent = num;
					vis(n, { fontSize: "12px", fontWeight: "700", color, lineHeight: "1.4" });
					const l = c.createSpan();
					l.textContent = label;
					vis(l, { fontSize: "10px", color: "var(--text-muted)", lineHeight: "1.4" });
					c.addEventListener("mouseenter", () => paint(true));
					c.addEventListener("mouseleave", () => paint(false));
					// 点击胶囊 = 下钻：套用该指标的筛选 / 排序（select 会在重绘时同步为新值）
					c.addEventListener("click", () => {
						if (opts.filter) this.filter = opts.filter;
						if (opts.sort) this.sort = opts.sort;
						this.renderDom();
					});
				};

				const tgt = fmtCount(target);
				mk(`${this.summary.total}`, "总", "var(--text-normal)", {
					filter: "all", active: this.filter === "all",
					tip: "库中全部 Markdown 笔记数（含已排除 / 已忽略）。点击查看全部。",
				});
				mk(`${this.summary.recentDone}`, `近${RECENT_DONE_DAYS}达标`, "var(--vc-moss, #7f9e74)", {
					filter: "recent", active: this.filter === "recent",
					tip: `近 ${RECENT_DONE_DAYS} 天内修改过、且正文字数已达目标（${tgt}）的笔记数（累计已达标 ${this.summary.done} 篇）。点击查看近期达标清单。`,
				});
				mk(`${this.summary.incomplete}`, "未达标", "var(--vc-clay, #b07d56)", {
					filter: "incomplete", active: this.filter === "incomplete",
					tip: `计入考核、正文字数 < 目标（${tgt}）的笔记数。点击查看。`,
				});
				mk(`${Math.round(this.summary.avgProgress * 100)}%`, "进度", "var(--text-normal)", {
					filter: "all", sort: "progress-asc",
					tip: "计入考核笔记的「正文字数 ÷ 目标」平均值（单篇封顶 100%）。点击按最缺优先列出全部。",
				});
				mk(fmtCount(this.summary.pendingWords), "待补", "var(--vc-amber, #c79a4b)", {
					filter: "incomplete", sort: "progress-asc",
					tip: "所有未达标笔记距离目标还差的正文字数之和。点击查看未达标清单。",
				});
				mk(`${this.summary.excluded + this.summary.ignored}`, "排除", "var(--text-muted)", {
					filter: "excluded", active: this.filter === "excluded",
					tip: `被排除规则命中 ${this.summary.excluded} 篇、手动忽略 ${this.summary.ignored} 篇。点击查看已排除。`,
				});

				// ── 筛选工具条（卡片体内第二段，与胶囊行用细分隔线分开）──
				const tb = body.createDiv({ cls: "vc-inc-tb" });
				lay(tb, { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px", padding: "6px 8px" });
				const fsel = tb.createEl("select");
				styleControl(fsel);
				addOpt(fsel, "incomplete", "未达标");
				addOpt(fsel, "recent", `近${RECENT_DONE_DAYS}天达标`);
				addOpt(fsel, "all", "全部（含已达标）");
				addOpt(fsel, "done", "已达标");
				addOpt(fsel, "excluded", "已排除");
				addOpt(fsel, "ignored", "已忽略");
				fsel.value = this.filter;
				fsel.addEventListener("change", () => {
					this.filter = fsel.value as FilterKey;
					this.renderDom();
				});
				const ssel = tb.createEl("select");
				styleControl(ssel);
				addOpt(ssel, "progress-asc", "最缺优先");
				addOpt(ssel, "progress-desc", "最接近优先");
				addOpt(ssel, "words-desc", "字数最多优先");
				addOpt(ssel, "path-asc", "路径排序");
				ssel.value = this.sort;
				ssel.addEventListener("change", () => {
					this.sort = ssel.value as SortKey;
					this.renderDom();
				});
				const search = tb.createEl("input", { type: "text" });
				styleControl(search);
				lay(search, { flex: "1 1 120px", minWidth: "100px" });
				search.placeholder = "搜索文件名…";
				search.value = this.query;
				search.addEventListener("input", () => {
					this.query = search.value;
					this.renderDom();
				});
			},
		});
		// 卡片体建完后把头卡与列表的间距留给列表 padding（卡片自身只有下边距）
		void card;

		// ── 列表 ──
		const list = root.createDiv();
		lay(list, { flex: "1", overflowY: "auto", minHeight: "0", padding: "8px 10px" });

		const counted = this.stats.filter((s) => !s.excluded && !s.ignored);
		let rows = counted;
		if (this.filter === "incomplete") rows = counted.filter((s) => s.words < target);
		else if (this.filter === "recent") rows = counted.filter((s) => isRecentDone(s, target));
		else if (this.filter === "done") rows = counted.filter((s) => s.words >= target);
		else if (this.filter === "excluded") rows = this.stats.filter((s) => s.excluded);
		else if (this.filter === "ignored") rows = this.stats.filter((s) => s.ignored);

		if (this.query.trim()) {
			const q = this.query.trim().toLowerCase();
			rows = rows.filter(
				(s) => s.file.basename.toLowerCase().includes(q) || s.file.path.toLowerCase().includes(q),
			);
		}

		const pctOf = (s: NoteStat) => Math.min(1, s.words / Math.max(1, target));
		rows.sort((a, b) => {
			switch (this.sort) {
				case "progress-desc": return pctOf(b) - pctOf(a);
				case "words-desc": return b.words - a.words;
				case "path-asc": return a.file.path.localeCompare(b.file.path);
				default: return pctOf(a) - pctOf(b);
			}
		});

		// ── 两个「清理」专题分区（2026-11-01）──
		// 常驻列表最前、**不受筛选影响**：待废弃 / 空文件跟"写没写够字数"是两件事，
		// 但它们最该被顺手清掉。默认折叠，避免侧栏首屏被这两块吃掉。
		this.renderCleanupSections(list, counted, target, pctOf);

		if (rows.length === 0) {
			const empty = list.createDiv();
			empty.textContent = this.filter === "incomplete"
				? "没有未达标的笔记（排除规则之外）。"
				: this.filter === "recent"
					? `近 ${RECENT_DONE_DAYS} 天内没有新达标的笔记。`
					: "没有匹配的笔记。";
			vis(empty, {
				padding: "20px 10px", textAlign: "center", color: "var(--text-muted)", fontSize: "13px",
			});
		}

		if (this.viewMode === "group") {
			this.renderGrouped(list, rows, target, pctOf);
			return;
		}
		for (const s of rows) this.renderRow(s, target, list);
	}

	/**
	 * 两个「清理」专题分区：**待废弃** 与 **空文件**。
	 *
	 * 三条约定的理由：
	 *  - 不受筛选下拉影响（用户选的「未达标 / 已达标」是写作视角，这两个是清理视角）；
	 *  - 有内容才渲染（0 篇时挂个空标题只会教人忽略它）；
	 *  - 一篇只出现在一个分区（既空又标了待废弃 → 只进「待废弃」，重复出现会让人以为有两篇）。
	 */
	private renderCleanupSections(
		list: HTMLElement,
		counted: NoteStat[],
		target: number,
		pctOf: (s: NoteStat) => number,
	): void {
		const q = this.query.trim().toLowerCase();
		const hitQuery = (s: NoteStat): boolean =>
			!q || s.file.basename.toLowerCase().includes(q) || s.file.path.toLowerCase().includes(q);
		const byPath = (a: NoteStat, b: NoteStat): number => a.file.path.localeCompare(b.file.path);

		const deprecated = counted.filter((s) => s.deprecated && hitQuery(s)).sort(byPath);
		const taken = new Set(deprecated.map((s) => s.file.path));
		const empty = counted
			.filter((s) => s.empty && !taken.has(s.file.path) && hitQuery(s))
			.sort(byPath);

		if (deprecated.length) {
			this.renderGroupSection(
				list,
				{
					id: SECTION_DEPRECATED,
					name: "待废弃",
					color: "var(--vc-clay, #b07d56)",
					rule: "frontmatter 里标了「待废弃 / 废弃 / 待删除」的笔记（任意属性名都认）",
				},
				deprecated,
				target,
				pctOf,
				{
					defaultCollapsed: true,
					meta: `${deprecated.length} 篇 · 建议清理`,
					icon: "alert-triangle",
					tone: "warn",
				},
			);
		}
		if (empty.length) {
			this.renderGroupSection(
				list,
				{
					id: SECTION_EMPTY_FILES,
					name: "空文件",
					color: "var(--text-muted)",
					rule: "0 字节或没有任何正文的笔记（与仪表盘「空文件」同口径）",
				},
				empty,
				target,
				pctOf,
				{
					defaultCollapsed: true,
					meta: `${empty.length} 篇 · 0 字`,
					icon: "file-x",
					tone: "muted",
					simple: true,
				},
			);
		}
	}

	/** 分组视图：按自定义分组归类渲染（组头可折叠），末尾是「未分组」桶。 */
	private renderGrouped(
		list: HTMLElement,
		rows: NoteStat[],
		target: number,
		pctOf: (s: NoteStat) => number,
	): void {
		const groups = (this.plugin.settings.incompleteGroups ?? [])
			.slice()
			.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
		// 还没定义任何分组：不要只甩一张空白提示卡（用户第一次用会觉得「列表空了」，
		// 还要研究半天怎么建组），而是①把笔记直接放进「未分类」桶显示出来；②给一个显式的「＋ 新建分组」入口。
		if (groups.length === 0) {
			const banner = list.createDiv({ cls: "vc-inc-group-tip" });
			banner.createSpan({
				text: "还没有分组。新建分组可按你的维度（标签 / 文件夹 / 关键词）归类这些笔记。",
			});
			const addBtn = banner.createEl("button", { text: "＋ 新建分组", cls: "vc-inc-newgroup" });
			addBtn.addEventListener("click", () => this.openGroupManager());
			// 未分类桶：先把所有笔记摆出来，避免分组视图片刻空白
			this.renderGroupSection(
				list,
				{ id: UNGROUPED_ID, name: "未分类", rule: "尚未创建分组，所有笔记暂归此处" },
				rows,
				target,
				pctOf,
			);
			return;
		}
		const pinned = this.plugin.settings.pinnedGroups ?? {};
		const buckets = new Map<string, NoteStat[]>();
		for (const s of rows) {
			const gid = groupOf(s, groups, pinned);
			if (!buckets.has(gid)) buckets.set(gid, []);
			buckets.get(gid)!.push(s);
		}
		// 展示顺序 = 分组定义顺序，「未分组」永远垫底。
		// **空组也要渲染**：若直接跳过，规则写错时「组凭空消失」，既察觉不到也无从调整。
		const order: Array<{ id: string; name: string; color?: string; rule: string }> = groups.map((g) => ({
			id: g.id,
			name: g.name,
			color: g.color,
			rule: groupRuleText(g),
		}));
		if (buckets.has(UNGROUPED_ID)) {
			order.push({ id: UNGROUPED_ID, name: "未分组", rule: "未命中任何分组规则的笔记" });
		}

		for (const g of order) {
			this.renderGroupSection(list, g, buckets.get(g.id) ?? [], target, pctOf);
		}
	}

	/**
	 * 单个分组块：组头（色条 + 可选图标 + 折叠箭头 + 名称 + 篇数/均进度/缺口）+ 组内行。
	 *
	 * `opts` 只给「清理」专题分区用（2026-11-01）：
	 *  - `defaultCollapsed`：默认折叠（它们的折叠状态记在 `expandedSections`，与自定义分组互不干扰）；
	 *  - `meta`：替换「N 篇 · 均 X% · 缺 Y」——空文件谈平均进度没有意义；
	 *  - `icon` / `tone`：给分区一个可辨识的图标（⚠ 待废弃 / 🗑 空文件）；
	 *  - `simple`：组内行用简版（不画进度条、不显示「还需 N 字」，因为空文件恒为 0 字）。
	 */
	private renderGroupSection(
		list: HTMLElement,
		g: { id: string; name: string; color?: string; rule: string },
		items: NoteStat[],
		target: number,
		pctOf: (s: NoteStat) => number,
		opts?: {
			defaultCollapsed?: boolean;
			meta?: string;
			icon?: string;
			tone?: "warn" | "muted";
			simple?: boolean;
		},
	): void {
		const sec = list.createDiv();
		sec.addClass("vc-inc-group");
		sec.dataset.section = g.id;
		lay(sec, { marginBottom: "10px" });

		const defaultCollapsed = opts?.defaultCollapsed === true;
		let isCol = defaultCollapsed
			? !this.expandedSections.has(g.id)
			: this.collapsedGroups.has(g.id);

		const head = sec.createDiv();
		head.addClass("vc-inc-group-head");
		lay(head, { display: "flex", alignItems: "center", gap: "7px", padding: "6px 9px", minWidth: "0" });
		vis(head, {
			borderRadius: "8px", cursor: "pointer",
			background: "var(--background-secondary)",
			border: "1px solid var(--background-modifier-border)",
		});

		const stripe = head.createSpan();
		lay(stripe, { width: "3px", height: "15px", flexShrink: "0" });
		vis(stripe, { borderRadius: "999px", background: g.color || "var(--interactive-accent)" });

		// 分区图标（仅专题分区有）：着色区分「该删的（clay）」与「空的（muted）」
		if (opts?.icon) {
			const ic = head.createSpan();
			setIcon(ic, opts.icon);
			vis(ic, {
				color: opts.tone === "warn" ? "var(--vc-clay, #b07d56)" : "var(--text-muted)",
				display: "flex",
				flexShrink: "0",
			});
		}

		const caret = head.createSpan();
		setIcon(caret, isCol ? "chevron-right" : "chevron-down");
		vis(caret, { color: "var(--text-muted)", display: "flex", flexShrink: "0" });

		const name = head.createSpan();
		name.textContent = g.name;
		vis(name, {
			fontSize: "13px", fontWeight: "700", color: "var(--text-normal)",
			whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
		});
		lay(name, { minWidth: "0" });

		const avg = Math.round((items.reduce((s, it) => s + pctOf(it), 0) / Math.max(1, items.length)) * 100);
		const pending = items
			.filter((it) => it.words < target)
			.reduce((s, it) => s + (target - it.words), 0);
		const meta = head.createSpan();
		meta.textContent =
			opts?.meta ?? `${items.length} 篇 · 均 ${avg}%` + (pending > 0 ? ` · 缺 ${fmtCount(pending)}` : "");
		vis(meta, { fontSize: "10px", color: "var(--text-muted)", whiteSpace: "nowrap", flexShrink: "0" });
		lay(meta, { marginLeft: "auto" });

		head.title = `${g.name}　——　${g.rule}`;

		// ── 拖拽落点：把行拖到这个组（组头或组身）= 归入该组 ──
		// 必须挂在空组分支**之前**，否则空组接不到 drop，"往空组里拖"会失败。
		const acceptDrag = (e: DragEvent) => {
			if (!this.draggingPath) return;
			e.preventDefault();
			if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
			sec.addClass("is-droptarget");
		};
		sec.addEventListener("dragenter", acceptDrag);
		sec.addEventListener("dragover", acceptDrag);
		sec.addEventListener("dragleave", () => sec.removeClass("is-droptarget"));
		sec.addEventListener("drop", (e) => {
			e.preventDefault();
			sec.removeClass("is-droptarget");
			const path = this.draggingPath || e.dataTransfer?.getData("text/plain") || "";
			this.draggingPath = null;
			if (!path) return;
			// 拖到「未分组」= 取消固定，回到规则判定
			void this.assignGroup(path, g.id === UNGROUPED_ID ? null : g.id);
		});

		// 空组：组头压暗并给出「怎么改」的提示，不留一个无声无息的空洞
		if (items.length === 0) {
			vis(head, { opacity: "0.62" });
			const hint = sec.createDiv();
			hint.textContent = "暂无匹配的笔记 —— 可在「管理分组」里调整规则";
			vis(hint, { fontSize: "11px", color: "var(--text-faint)" });
			lay(hint, { marginLeft: "10px", marginTop: "4px" });
			return;
		}

		const body = sec.createDiv();
		body.addClass("vc-inc-group-body");
		lay(body, { paddingLeft: "8px", marginTop: "6px" });
		body.style.display = isCol ? "none" : "";
		for (const s of items) this.renderRow(s, target, body, { simple: opts?.simple === true });

		// 纯 DOM 显隐，不重渲染（避免滚动跳顶）
		head.addEventListener("click", () => {
			isCol = !isCol;
			// 默认折叠的分区（专题分区）记「展开」，自定义分组记「折叠」——两套状态互不污染
			if (defaultCollapsed) {
				if (isCol) this.expandedSections.delete(g.id);
				else this.expandedSections.add(g.id);
			} else if (isCol) this.collapsedGroups.add(g.id);
			else this.collapsedGroups.delete(g.id);
			body.style.display = isCol ? "none" : "";
			setIcon(caret, isCol ? "chevron-right" : "chevron-down");
		});
	}

	private openGroupManager(): void {
		new NoteGroupManagerModal(this.app, this.plugin, () => this.renderDom()).open();
	}

	private renderRow(
		s: NoteStat,
		target: number,
		parent: HTMLElement,
		opts?: { simple?: boolean },
	): void {
		// 简版行（2026-11-01，空文件分区用）：不画进度条、不显示「还需 N 字」——
		// 空文件恒为 0 字，"还需 2w" 只会变成噪音。
		const simple = opts?.simple === true;
		// 挂在传入的 list 下（此前误用 this.contentEl，元素先落到 contentEl 再被 appendChild
		// 搬移，异常时会残留在视图根部）。
		const row = parent.createDiv();
		row.addClass("vc-inc-row");
		// 三行制（侧栏窄，横向并排会把文档名挤到不可见）：
		//   行1 文档名独占一行（省略号截断，hover 看全名）
		//   行2 进度条 + 当前/目标字数
		//   行3 还需字数 · 标签 · 状态徽章 · 忽略按钮
		lay(row, {
			display: "flex", flexDirection: "column",
			gap: "5px", padding: "8px 10px", marginBottom: "6px",
		});
		vis(row, {
			borderRadius: "8px",
			background: "var(--background-secondary)",
			border: "1px solid var(--background-modifier-border)",
			cursor: "pointer",
		});
		if (s.excluded || s.ignored) vis(row, { opacity: "0.62" });
		row.addEventListener("mouseenter", () => vis(row, { background: "var(--background-modifier-hover)" }));
		row.addEventListener("mouseleave", () => vis(row, { background: "var(--background-secondary)" }));
		row.addEventListener("click", (e) => {
			// 拖拽结束后浏览器还会补发一个 click，别把它当成"打开笔记"
			if (Date.now() - this.dragEndedAt < 300) return;
			if ((e.target as HTMLElement).closest("button")) return;
			void this.app.workspace.getLeaf(false).openFile(s.file);
		});

		// ── 归组三件套：拖拽（桌面，落在组头/组身）/ 右键（桌面）/ 长按（触屏）──
		if (this.viewMode === "group") {
			row.setAttribute("draggable", "true");
			row.addEventListener("dragstart", (e) => {
				this.draggingPath = s.file.path;
				row.addClass("is-dragging");
				if (e.dataTransfer) {
					e.dataTransfer.setData("text/plain", s.file.path);
					e.dataTransfer.effectAllowed = "move";
				}
			});
			row.addEventListener("dragend", () => {
				this.draggingPath = null;
				this.dragEndedAt = Date.now();
				row.removeClass("is-dragging");
				this.clearDropTargets();
			});
		}
		if (!TOUCH) {
			row.addEventListener("contextmenu", (e) => {
				e.preventDefault();
				e.stopPropagation();
				this.openGroupMenuFor(s.file.path, e);
			});
		} else {
			// 触屏走长按——Android 长按本身也会发 contextmenu，二者只能取其一，避免弹两次
			longPress(row, (ev) => this.openGroupMenuFor(s.file.path, ev as unknown as MouseEvent));
		}

		// 行1：文档名
		const l1 = row.createDiv();
		lay(l1, { display: "flex", alignItems: "center", gap: "6px", minWidth: "0" });
		const name = l1.createDiv();
		name.textContent = s.file.basename;
		name.title = s.file.basename; // 三行截断后悬停看完整名称
		// 最多显示 3 行，超出才省略：窄屏也能看清大半文件名，而非被压成单行截断
		vis(name, {
			fontSize: "13px", fontWeight: "600", color: "var(--text-normal)",
			display: "-webkit-box", webkitBoxOrient: "vertical",
			webkitLineClamp: "3", lineClamp: "3",
			whiteSpace: "normal", overflow: "hidden",
		});
		lay(name, { flex: "1 1 auto", minWidth: "0", lineHeight: "1.35" });

		// 行2：进度条 + 字数（简版跳过：0 字的进度条没有信息量）
		if (!simple) {
			const l2 = row.createDiv();
			lay(l2, { display: "flex", alignItems: "center", gap: "8px", minWidth: "0" });
			const barBg = l2.createDiv();
			lay(barBg, { flex: "1 1 auto", minWidth: "0", height: "6px" });
			vis(barBg, { borderRadius: "999px", overflow: "hidden", background: "var(--background-modifier-border)" });
			const bar = barBg.createDiv();
			const pct = Math.min(1, s.words / Math.max(1, target));
			lay(bar, { height: "100%", width: `${Math.round(pct * 100)}%` });
			vis(bar, {
				background: s.words >= target ? "var(--vc-moss, #7f9e74)" : "var(--vc-clay, #b07d56)",
			});
			const wcount = l2.createDiv();
			wcount.textContent = `${fmtCount(s.words)}/${fmtCount(target)}`;
			vis(wcount, { fontSize: "11px", color: "var(--text-muted)", whiteSpace: "nowrap" });
			lay(wcount, { flexShrink: "0" });
		}

		// 行3：还需 + 标签 + 徽章 + 忽略
		const l3 = row.createDiv();
		lay(l3, { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", rowGap: "4px" });
		if (!simple && s.words < target && !s.excluded && !s.ignored) {
			const need = l3.createSpan();
			need.textContent = `还需${fmtCount(target - s.words)}`;
			vis(need, { fontSize: "10px", color: "var(--vc-amber, #c79a4b)", whiteSpace: "nowrap", flexShrink: "0" });
		}
		// 简版行把「字数」摆出来（省掉进度条后，用户仍要看到它到底多空）
		if (simple) {
			const wc = l3.createSpan();
			wc.textContent = `${fmtCount(s.words)} 字`;
			vis(wc, { fontSize: "10px", color: "var(--text-faint)", whiteSpace: "nowrap", flexShrink: "0" });
		}
		const metaParts: string[] = [];
		if (s.excluded) metaParts.push(s.excludeReason);
		if (s.ignored) metaParts.push("已忽略");
		if (s.tags.length) metaParts.push("#" + s.tags.slice(0, 3).join(" #"));
		if (metaParts.length) {
			const meta = l3.createSpan();
			meta.textContent = metaParts.join(" · ");
			meta.title = meta.textContent;
			vis(meta, {
				fontSize: "10px", color: "var(--text-muted)",
				whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
			});
			lay(meta, { flex: "1 1 auto", minWidth: "0" });
		}
		const badge = l3.createSpan();
		const mutedBadge = s.excluded || s.ignored || simple;
		if (s.excluded) badge.textContent = "排除";
		else if (s.ignored) badge.textContent = "忽略";
		else if (simple) badge.textContent = "空";
		else if (s.words >= target) badge.textContent = "达标";
		else badge.textContent = "未达标";
		vis(badge, {
			fontSize: "10px", padding: "1px 6px", borderRadius: "999px", whiteSpace: "nowrap",
			background: mutedBadge
				? "color-mix(in srgb, var(--text-muted) 20%, transparent)"
				: s.words >= target
					? "color-mix(in srgb, var(--vc-moss, #7f9e74) 22%, transparent)"
					: "color-mix(in srgb, var(--vc-clay, #b07d56) 22%, transparent)",
			color: mutedBadge
				? "var(--text-muted)"
				: s.words >= target
					? "var(--vc-moss, #7f9e74)"
					: "var(--vc-clay, #b07d56)",
		});
		lay(badge, { flexShrink: "0", marginLeft: "auto" });

		if (!s.excluded) {
			const act = l3.createEl("button");
			act.textContent = s.ignored ? "恢复" : "忽略";
			vis(act, {
				fontSize: "10px", padding: "1px 6px", borderRadius: "6px", cursor: "pointer",
				background: "transparent", border: "1px solid var(--background-modifier-border)",
				color: "var(--text-muted)",
			});
			lay(act, { flexShrink: "0" });
			act.addEventListener("click", (e) => {
				e.stopPropagation();
				const cfg = this.ensureCfg();
				if (s.ignored) {
					cfg.ignoredPaths = cfg.ignoredPaths.filter((p) => p !== s.file.path);
				} else if (!cfg.ignoredPaths.includes(s.file.path)) {
					cfg.ignoredPaths.push(s.file.path);
				}
				void this.plugin.saveSettings().then(() => this.refresh());
			});
		}

		// 平铺态也标出所属分组（有分组定义时才显示）：「像文件夹那样」一眼看出它属于哪一类，
		// 点一下直接切到分组视图并展开该组（省掉「切模式 → 找组 → 展开」三步）。
		const gAll = this.plugin.settings.incompleteGroups ?? [];
		if (this.viewMode === "flat" && gAll.length > 0 && !s.excluded && !s.ignored) {
			const gid = groupOf(s, gAll, this.plugin.settings.pinnedGroups ?? {});
			const g = gAll.find((x) => x.id === gid);
			const chip = l3.createSpan();
			chip.textContent = g ? g.name : "未分组";
			chip.title = (g ? `分组「${g.name}」：${groupRuleText(g)}` : "未命中任何分组") + "（点击切到分组视图）";
			vis(chip, {
				fontSize: "10px", padding: "1px 7px", borderRadius: "999px", whiteSpace: "nowrap",
				cursor: "pointer",
				background: "color-mix(in srgb, var(--interactive-accent) 14%, transparent)",
				color: "var(--text-normal)",
			});
			lay(chip, { flexShrink: "0" });
			chip.addEventListener("click", (e) => {
				e.stopPropagation();
				this.viewMode = "group";
				this.collapsedGroups.delete(gid); // 目标组保证是展开的
				this.renderDom();
			});
		}

		// 归组（仅分组视图）：手动固定到某个组，**优先于规则**——兜住规则覆盖不到的长尾。
		// 已固定的显示「改组」，并给出当前所属组名，避免「这篇在哪组」靠猜。
		if (this.viewMode === "group" && !s.excluded) {
			const pinned = this.plugin.settings.pinnedGroups ?? {};
			const gid = pinned[s.file.path];
			const gname = gid
				? (this.plugin.settings.incompleteGroups ?? []).find((g) => g.id === gid)?.name
				: undefined;
			const gbtn = l3.createEl("button", { text: gid ? "改组" : "归组" });
			gbtn.title = gid
				? `已固定到「${gname ?? gid}」，点击改到其它组或取消固定`
				: "手动归入某个分组（优先于规则匹配）";
			vis(gbtn, {
				fontSize: "10px", padding: "1px 6px", borderRadius: "6px", cursor: "pointer",
				background: gid ? "color-mix(in srgb, var(--interactive-accent) 16%, transparent)" : "transparent",
				border: "1px solid var(--background-modifier-border)",
				color: "var(--text-muted)",
			});
			lay(gbtn, { flexShrink: "0" });
			gbtn.addEventListener("click", (e) => {
				e.stopPropagation();
				new GroupPickModal(this.app, this.plugin, s.file.path, () => this.renderDom()).open();
			});
		}
	}

	/** 清掉所有落点高亮（拖拽结束 / 落点切换时）。 */
	private clearDropTargets(): void {
		this.contentEl
			.querySelectorAll(".vc-inc-group.is-droptarget")
			.forEach((el) => el.removeClass("is-droptarget"));
	}

	/**
	 * 把笔记归入分组（gid 为空 = 取消固定，回到规则判定）。
	 * 拖拽落点与「移到分组」菜单共用这一条写入路径。
	 */
	private async assignGroup(path: string, gid: string | null): Promise<void> {
		const changed = await setPinnedGroup(this.plugin, path, gid);
		if (!changed) return;
		const name = (this.plugin.settings.incompleteGroups ?? []).find((g) => g.id === gid)?.name;
		new Notice(gid ? `已归入「${name ?? gid}」` : "已取消固定，按规则重新判定");
		this.renderDom();
	}

	/**「移到分组」菜单：桌面右键 / 触屏长按共用。 */
	private openGroupMenuFor(path: string, at?: MouseEvent | null): void {
		const groups = [...(this.plugin.settings.incompleteGroups ?? [])].sort(
			(a, b) => (a.order ?? 0) - (b.order ?? 0),
		);
		if (!groups.length) {
			new Notice("还没有自定义分组 —— 先点右上角「管理分组」新建一个");
			return;
		}
		const cur = this.plugin.settings.pinnedGroups?.[path];
		const menu = new Menu();
		for (const g of groups) {
			menu.addItem((item) => {
				item.setTitle(`移到「${g.name}」`);
				item.setChecked(cur === g.id);
				item.onClick(() => void this.assignGroup(path, g.id));
			});
		}
		if (cur) {
			menu.addItem((item) => {
				item.setTitle("取消固定（回到规则判定）");
				item.onClick(() => void this.assignGroup(path, null));
			});
		}
		if (at) menu.showAtMouseEvent(at);
		else menu.showAtPosition({ x: 0, y: 0 });
	}

	private openSettings(): void {
		const anyApp = this.app as unknown as { setting?: { open(): void; plugin?: { settingTab?: { revealIncomplete?: () => void } } }; settingTab?: { revealIncomplete?: () => void } };
		const setting = anyApp.setting;
		if (setting) {
			setting.open();
			const tab = anyApp.settingTab ?? (this.plugin as unknown as { settingTab?: { revealIncomplete?: () => void } }).settingTab;
			if (tab && typeof tab.revealIncomplete === "function") tab.revealIncomplete();
		} else {
			new Notice("请在「设置 → 未完成笔记」中配置目标字数、排除文件夹与标签。");
		}
	}

	/** 打开「选择忽略的文件夹 / 标签」弹窗，让用户自己勾选要排除的范围。 */
	private openExcludePicker(): void {
		const modal = new ExcludePickerModal(this.app, this.plugin, () => this.refresh());
		modal.open();
	}

	/** 打开进度最低的未达标笔记（排除文件夹/标签/已忽略外的、字数 < 目标）。 */
	private openMostNeeded(): void {
		const cfg = this.plugin.settings.incompleteNotes ?? DEFAULT_SETTINGS.incompleteNotes;
		const target = cfg.targetWords;
		const candidates = this.stats.filter((s) => !s.excluded && !s.ignored && s.words < target);
		if (candidates.length === 0) {
			new Notice("没有未达标的笔记可以续写。");
			return;
		}
		candidates.sort((a, b) => a.words / Math.max(1, target) - b.words / Math.max(1, target));
		void this.app.workspace.getLeaf(false).openFile(candidates[0].file);
	}
}

// ── 忽略文件夹 / 标签 选择弹窗（Obsidian 原生自动补全）──

class ExcludePickerModal extends Modal {
	private chosenFolders = new Set<string>();
	private chosenTags = new Set<string>();
	private fChips!: HTMLElement;
	private tChips!: HTMLElement;
	private onSaved: () => void;

	constructor(app: App, private plugin: VaultChangelog, onSaved: () => void) {
		super(app);
		this.onSaved = onSaved;
		const cfg = plugin.settings.incompleteNotes ?? DEFAULT_SETTINGS.incompleteNotes;
		for (const f of cfg.excludeFolders) this.chosenFolders.add(f);
		// metadataCache.getTags() 返回带 #；存储与 getNoteTags 对齐（不带 #）以便 compute 匹配
		for (const t of cfg.excludeTags) this.chosenTags.add(t.replace(/^#/, ""));
	}

	async onOpen(): Promise<void> {
		const { contentEl } = this;
		contentEl.empty();
		vis(contentEl, { padding: "0" });
		const root = contentEl.createDiv();
		lay(root, { display: "flex", flexDirection: "column", maxHeight: "72vh" });

		const head = root.createDiv();
		lay(head, { display: "flex", alignItems: "center", gap: "8px", padding: "12px 14px" });
		vis(head, { borderBottom: "1px solid var(--background-modifier-border)" });
		const h = head.createEl("h3");
		h.textContent = "选择要忽略的文件夹 / 标签";
		vis(h, { margin: "0", fontSize: "15px", fontWeight: "600", color: "var(--text-normal)" });

		const body = root.createDiv();
		lay(body, { flex: "1", overflowY: "auto", minHeight: "0", padding: "10px 14px" });

		// 文件夹
		const fSection = body.createDiv();
		const fTitle = fSection.createEl("div");
		fTitle.textContent = "文件夹（其下所有笔记不计入达标考核）";
		vis(fTitle, { fontSize: "12px", fontWeight: "600", color: "var(--text-muted)", marginBottom: "4px" });
		const fHint = fSection.createEl("div");
		fHint.textContent = "开始输入时，Obsidian 会自动列出匹配文件夹，选中即可忽略。";
		vis(fHint, { fontSize: "11px", color: "var(--text-faint)", marginBottom: "6px" });
		const fInput = fSection.createEl("input", { type: "text", placeholder: "输入文件夹名…" });
		vis(fInput, {
			fontSize: "13px", color: "var(--text-normal)", background: "var(--background-secondary)",
			border: "1px solid var(--background-modifier-border)", borderRadius: "6px", padding: "6px 8px",
		});
		lay(fInput, { width: "100%", boxSizing: "border-box" });
		new FolderInputSuggest(this.app, fInput, (f) => {
			this.chosenFolders.add(f.path);
			this.renderChips();
		});
		this.fChips = fSection.createDiv();
		lay(this.fChips, { display: "flex", flexWrap: "wrap", gap: "6px", marginTop: "8px" });

		// 标签
		const tSection = body.createDiv();
		lay(tSection, { marginTop: "14px" });
		const tTitle = tSection.createEl("div");
		tTitle.textContent = "标签（带该标签的笔记不计入达标考核，如 日记）";
		vis(tTitle, { fontSize: "12px", fontWeight: "600", color: "var(--text-muted)", marginBottom: "4px" });
		const tHint = tSection.createEl("div");
		tHint.textContent = "开始输入时，Obsidian 会自动列出匹配标签，选中即可忽略。";
		vis(tHint, { fontSize: "11px", color: "var(--text-faint)", marginBottom: "6px" });
		const tInput = tSection.createEl("input", { type: "text", placeholder: "输入标签名…" });
		vis(tInput, {
			fontSize: "13px", color: "var(--text-normal)", background: "var(--background-secondary)",
			border: "1px solid var(--background-modifier-border)", borderRadius: "6px", padding: "6px 8px",
		});
		lay(tInput, { width: "100%", boxSizing: "border-box" });
		new TagInputSuggest(this.app, tInput, (t) => {
			this.chosenTags.add(t.replace(/^#/, ""));
			this.renderChips();
		});
		this.tChips = tSection.createDiv();
		lay(this.tChips, { display: "flex", flexWrap: "wrap", gap: "6px", marginTop: "8px" });

		this.renderChips();

		// 底部
		const foot = root.createDiv();
		lay(foot, { display: "flex", justifyContent: "flex-end", gap: "8px", padding: "10px 14px" });
		vis(foot, { borderTop: "1px solid var(--background-modifier-border)" });
		const cancel = foot.createEl("button");
		cancel.textContent = "取消";
		vis(cancel, {
			fontSize: "13px", padding: "5px 12px", borderRadius: "6px", cursor: "pointer",
			background: "var(--background-secondary)", border: "1px solid var(--background-modifier-border)",
			color: "var(--text-normal)",
		});
		cancel.addEventListener("click", () => this.close());
		const ok = foot.createEl("button");
		ok.textContent = "确定";
		vis(ok, {
			fontSize: "13px", fontWeight: "600", padding: "5px 14px", borderRadius: "6px", cursor: "pointer",
			background: "var(--interactive-accent)", border: "none", color: "var(--text-on-accent)",
		});
		ok.addEventListener("click", async () => {
			const cfg = this.plugin.settings.incompleteNotes ?? DEFAULT_SETTINGS.incompleteNotes;
			cfg.excludeFolders = [...this.chosenFolders];
			cfg.excludeTags = [...this.chosenTags];
			await this.plugin.saveSettings();
			this.onSaved();
			this.close();
		});
	}

	private renderChips(): void {
		this.fChips.empty();
		this.tChips.empty();
		if (this.chosenFolders.size === 0) {
			const e = this.fChips.createDiv();
			e.textContent = "（尚未选择文件夹）";
			vis(e, { fontSize: "11px", color: "var(--text-faint)" });
		}
		for (const f of [...this.chosenFolders].sort()) {
			this.fChips.appendChild(this.chipEl(f, "folder", () => {
				this.chosenFolders.delete(f);
				this.renderChips();
			}));
		}
		if (this.chosenTags.size === 0) {
			const e = this.tChips.createDiv();
			e.textContent = "（尚未选择标签）";
			vis(e, { fontSize: "11px", color: "var(--text-faint)" });
		}
		for (const t of [...this.chosenTags].sort()) {
			this.tChips.appendChild(this.chipEl(t, "tag", () => {
				this.chosenTags.delete(t);
				this.renderChips();
			}));
		}
	}

	private chipEl(label: string, kind: "folder" | "tag", onRemove: () => void): HTMLElement {
		const chip = document.createElement("span");
		lay(chip, { display: "inline-flex", alignItems: "center", gap: "4px" });
		vis(chip, {
			fontSize: "12px", color: "var(--text-normal)", padding: "2px 8px", borderRadius: "999px",
			background: "var(--background-secondary)", border: "1px solid var(--background-modifier-border)",
		});
		const txt = chip.createSpan();
		txt.textContent = kind === "tag" ? "#" + label : label;
		const x = chip.createSpan();
		x.textContent = "×";
		vis(x, { cursor: "pointer", color: "var(--text-muted)", fontWeight: "700", marginLeft: "2px" });
		x.addEventListener("click", (e) => {
			e.stopPropagation();
			onRemove();
		});
		return chip;
	}
}

// ── 模块级助手 ──

function styleControl(el: HTMLSelectElement | HTMLInputElement): void {
	// 2026-11-01：控件样式全部走 CSS 的 .vc-tb-control（不再内联 !important）。
	// 内联 !important 会把 :hover / :focus 的描边一起压死 —— 边框永远一个浓度，
	// 在 secondary 卡片上就是"有边框但看不见边界"（用户原话：两个下拉框与搜索框需要可见边界）。
	el.addClass("vc-tb-control");
}

function addOpt(sel: HTMLSelectElement, value: string, text: string): void {
	sel.createEl("option", { value, text });
}

function fmtCount(n: number): string {
	if (n >= 10000) return (n / 10000).toFixed(n >= 100000 ? 0 : 1) + "w";
	return n.toLocaleString("zh-CN");
}

function summarize(stats: NoteStat[], target: number): Summary {
	const counted = stats.filter((s) => !s.excluded && !s.ignored);
	const total = stats.length;
	const excluded = stats.filter((s) => s.excluded).length;
	const ignored = stats.filter((s) => s.ignored).length;
	const done = counted.filter((s) => s.words >= target).length;
	const recentDone = counted.filter((s) => isRecentDone(s, target)).length;
	const incomplete = counted.length - done;
	const pendingWords = counted
		.filter((s) => s.words < target)
		.reduce((a, s) => a + Math.max(0, target - s.words), 0);
	const avg = counted.length
		? counted.reduce((a, s) => a + Math.min(1, s.words / target), 0) / counted.length
		: 0;
	return { total, done, recentDone, incomplete, excluded, ignored, avgProgress: avg, pendingWords };
}
