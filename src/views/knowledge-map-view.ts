// 知识地图视图（KM-P1）：① 总览数据条 + ② 领域集合卡（含「无领域」）
// + ②.5 矩形树图（领域 → 关键词两层，点方块弹文件列表）
// + ④ 领域生命周期分析（生命周期堆叠条 + 下一层级关键词展开 + 趋势线）。
// 分类骨架：以设置项 kmTagRoots（默认「关键词」，可多根如「文章」）开头的标签（根后第1层=领域，第2层=关键词）。
// 设计来源：文档储存/2026-10-08/知识地图视图-设计方案.md (v3.1)。
import { ItemView, WorkspaceLeaf, TFile, Platform, Notice } from "obsidian";
import type VaultChangelog from "../main";
import { getNoteTags, getNoteWordCount, getReadingStatus } from "../reading-status";
import {
	buildDomainCards,
	buildDomainGrowthSeries,
	buildKmTreemap,
	computeKeywordCooccurrence,
	computeKeywordCloud,
	keywordMonths,
	notesCooccurring,
	domainOf,
	keywordOf,
	filterKeywordTags,
	classifyStage,
	type KmNote,
	type DomainCard,
	type KeywordCoPair,
	type KeywordCloudItem,
	type KmTreemapNode,
	type Stage,
	type GrowthMode,
	STAGE_NAMES,
} from "../core/knowledge-map-build";
import { buildRepoHistoryData } from "../core/repo-history-build";
import { fmtCount } from "../ui/components";
import { buildEmptyState } from "../ui/empty-state";
import { buildHeaderCard } from "../ui/header-card";
import { isHeadCollapsed, setHeadCollapsed } from "../ui/head-collapse";
import { buildKmDomainGrowthChart } from "../ui/km-domain-growth";
import { buildRepoHistoryCard } from "../ui/repo-history-card";
import { FileHistoryModal } from "../ui/file-history-modal";
import { PANEL_VIEW_TYPE } from "./changelog-panel-view";
import { buildKmTreemapView, KmFileListModal, type KmTreemapSizeBy } from "../ui/km-treemap";
import { swallow } from '../core/swallow'

export const KNOWLEDGE_MAP_VIEW_TYPE = "vault-changelog-knowledge-map";

const STAGE_COLORS: Record<Stage, string> = {
	1: "#9aa0a6", // 采集 灰
	2: "#4a90d9", // 归类 蓝
	3: "#e0a458", // 消化 琥珀
	4: "#4caf72", // 产出 绿
	5: "#b05a5a", // 陈旧 暗红
};

const HIGHLIGHT_KEYS = ["划线", "highlights", "highlight", "annotation", "annotations", "摘录", "摘录划线"];

const TREND_ICON: Record<DomainCard["trend"], string> = {
	up: "▲",
	down: "▼",
	flat: "▬",
};

/** 趋势的可读文案（用户 2026-10-14：想知道「哪些在上升、哪些在衰老」，光一个箭头看不懂）。 */
const TREND_TEXT: Record<DomainCard["trend"], string> = {
	up: "▲ 上升",
	down: "▼ 衰退",
	flat: "▬ 平稳",
};

/** 生命周期 5 阶段的一句话解释（「主导：X」的 tooltip 用；口径见 core/knowledge-map-build.ts）。 */
function stageExplain(staleDays: number): string {
	return (
		"「主导」= 这一组里占比最高的生命周期阶段。五个阶段（互斥）：\n" +
		"· 采集：刚创建，还没打分类标签；\n" +
		"· 归类：已有分类标签，但还没读 / 没被引用；\n" +
		"· 消化：已读、有评分或有划线摘录；\n" +
		"· 产出：被 2 篇以上的笔记引用（真正被用起来了）；\n" +
		`· 陈旧：既没消化也没产出、且超过 ${staleDays} 天没修改（「在衰老」的就是这类）。`
	);
}

/** 稳定色相：由领域 key 哈希，保证同一领域在同一次渲染里颜色一致、重排不跳色。 */
function kmHue(key: string): number {
	let h = 0;
	for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
	return h % 360;
}

/** 领域色：无领域用中性灰，其余用哈希色相的低饱和色。 */
function kmColor(card: Pick<DomainCard, "key" | "untagged">): string {
	if (card.untagged) return "var(--text-faint)";
	return `hsl(${kmHue(card.key)} 48% 55%)`;
}

/** 占比图最多直接画多少段，超出归入「其他」（避免极小碎片不可读）。 */
const SHARE_MAX_SEGMENTS = 12;

/** 文件列表排序口径（用户 2026-10-14：想按「最近改的 / 字多的 / 快陈旧的」看）。 */
type KmFileSort = "name" | "mtime" | "words" | "stage";

/** 文件列表每页条数。超出部分由「加载更多」按钮分页 —— 原来是死控件「展开全部 N 篇…」。 */
const KM_FILE_PAGE = 50;

/** 一条文件列表项：文件 + render() 已算好的 KmNote（排序/角标零额外成本）。 */
interface KmFileEntry {
	f: TFile;
	note: KmNote;
}

/** 某个文件面板的分页/排序状态（key = 面板元素，「加载更多」点击后提升 shown）。 */
interface KmFilePanelState {
	entries: KmFileEntry[];
	shown: number;
	sort: KmFileSort;
}

/** `YYYY-MM` → `YYYY年M月`（时间轴下拉显示用）。 */
function fmtMonth(m: string): string {
	const [y, mo] = m.split("-");
	return `${y}年${Number(mo)}月`;
}

export class KnowledgeMapView extends ItemView {
	plugin: VaultChangelog;
	private unsub: (() => void) | null = null;
	private rootEl: HTMLElement | null = null;
	private renderTimer: number | null = null;
	private closed = false;
	private rendering = false;
	private pendingRefresh = false;
	// 输入指纹：与标签树同策（01-5 同构问题），没变就不重画
	private lastSig: string | null = null;
	private forceNext = true;
	// 展开态（跨重渲染保留，避免重置）
	private expandedDomains = new Set<string>(); // card.key
	private expandedKeywords = new Map<string, Set<string>>(); // domainKey -> keywordKey set
	/** 增长图口径（月增量/累计），从设置读初始值；切换只存设置、不触发重渲染 */
	private kmGrowthMode: GrowthMode = "monthly";
	/** 文件面板的分片状态（key = 面板元素；「加载更多」按钮点击后提升 shown） */
	private kmFilePanels = new Map<HTMLElement, KmFilePanelState>();
	/** 文件列表排序（会话级；面板内可随时改） */
	private kmFileSort: KmFileSort = "name";
	/** 矩形树图面积度量（会话级；模块内切换只记状态，不触发整视图重渲染） */
	private kmTreemapSizeBy: KmTreemapSizeBy = "docCount";

	/** 知识地图标签根（设置项 kmTagRoots，多根）。空则核心回退默认「关键词」。 */
	private kmRoots(): string[] {
		const r = (this.plugin.settings as { kmTagRoots?: string[] }).kmTagRoots;
		return Array.isArray(r) ? r : [];
	}

	constructor(leaf: WorkspaceLeaf, plugin: VaultChangelog) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return KNOWLEDGE_MAP_VIEW_TYPE;
	}
	getDisplayText(): string {
		return "知识地图";
	}
	getIcon(): string {
		return "map";
	}

	async onOpen(): Promise<void> {
		this.closed = false;
		this.kmGrowthMode =
			(this.plugin.settings as { kmGrowthMode?: GrowthMode }).kmGrowthMode === "cumulative"
				? "cumulative"
				: "monthly";
		// 挂到 contentEl（.view-content，位于视图头下方）而非 containerEl：
		// .vc-km 是 absolute inset:0，挂 containerEl 会从容器最顶端铺起，
		// 总览条首行标签被「← 标题」视图头压住（2026-10-09 修复）。
		this.contentEl.style.setProperty("position", "relative");
		this.rootEl = this.contentEl.createDiv({ cls: "vc-km" });
		this.unsub = this.plugin.store.subscribe(() => this.refresh());
		this.registerEvent(this.app.vault.on("rename", () => this.plugin.store.refresh()));
		// metadataCache 频繁触发，防抖 1s 合并，避免放着不动也卡
		let mcTimer: number | null = null;
		this.registerEvent(
			this.app.metadataCache.on("changed", () => {
				if (mcTimer !== null) return;
				mcTimer = window.setTimeout(() => {
					mcTimer = null;
					this.plugin.store.refresh();
				}, 1000);
			}),
		);
		this.refresh();
	}

	async onClose(): Promise<void> {
		this.closed = true;
		this.unsub?.();
		this.unsub = null;
		if (this.renderTimer !== null) {
			clearTimeout(this.renderTimer);
			this.renderTimer = null;
		}
		this.rootEl = null;
	}

	private refresh(): void {
		const root = this.rootEl;
		if (!root) return;
		if (this.renderTimer !== null) clearTimeout(this.renderTimer);
		this.renderTimer = window.setTimeout(() => {
			this.renderTimer = null;
			if (this.rendering) {
				this.pendingRefresh = true;
				return;
			}
			void this.doRender(root);
		}, 220);
	}

	private async doRender(root: HTMLElement): Promise<void> {
		if (this.closed || !this.rootEl) return;
		try {
			const mc = this.app.metadataCache as unknown as { isIndexing?: () => boolean };
			if (mc.isIndexing && mc.isIndexing()) {
				this.pendingRefresh = true;
				return;
			}
		} catch (e) {
		  /* noop */
		  swallow('views/knowledge-map-view:silent', e)
		}
		// 指纹比对：文件集合 + 每个文件的标签都没变，就不碰 DOM（01-5 同构问题）
		const sig = this.inputSignature();
		const isFirstPaint = this.lastSig === null;
		if (!this.forceNext && sig === this.lastSig) return;
		this.forceNext = false;
		this.lastSig = sig;

		this.rendering = true;
		const scrollTop = root.scrollTop;
		try {
			// 离屏构建后一次性替换，避免每次广播都空白一帧
			const host = root.ownerDocument.createElement("div");
			if (isFirstPaint && root.isConnected) {
				root.empty();
				root.createDiv({ cls: "vc-km-loading", text: "正在统计…" });
				await new Promise((r) => requestAnimationFrame(() => r(null)));
			}
			await this.render(host);
			if (this.closed || !this.rootEl) return;
			root.replaceChildren(...Array.from(host.children));
			root.scrollTop = scrollTop;
		} finally {
			this.rendering = false;
			if (this.pendingRefresh) {
				this.pendingRefresh = false;
				this.refresh();
			}
		}
	}

	/** 渲染输入指纹：文件路径 + 标签集合（取 metadataCache，廉价）。 */
	private inputSignature(): string {
		const parts: string[] = [];
		for (const f of this.app.vault.getMarkdownFiles()) {
			parts.push(`${f.path}:${getNoteTags(this.app, f).join(",")}`);
		}
		return parts.join(";");
	}

	/** 反链反查：resolvedLinks 是 source→targets，这里反转为 target→入链数。 */
	private buildInbound(): Map<string, number> {
		const resolved = this.app.metadataCache.resolvedLinks as Record<string, Record<string, unknown>>;
		const m = new Map<string, number>();
		for (const src in resolved) {
			for (const tgt in resolved[src]) {
				m.set(tgt, (m.get(tgt) ?? 0) + 1);
			}
		}
		return m;
	}

	private async render(root: HTMLElement): Promise<void> {
		const files = this.app.vault.getMarkdownFiles();
		const inbound = this.buildInbound();
		const staleDays: number =
			(typeof (this.plugin.settings as { staleThresholdDays?: number }).staleThresholdDays === "number"
				? (this.plugin.settings as { staleThresholdDays?: number }).staleThresholdDays
				: 180) ?? 180;
		const now = Date.now();
		const notes: KmNote[] = files.map((f: TFile) => {
			const tags = getNoteTags(this.app, f);
			const fm = this.app.metadataCache.getFileCache(f)?.frontmatter ?? {};
			const rate = (fm as Record<string, unknown>)["评分"] ?? (fm as Record<string, unknown>)["rating"];
			const hasRating = typeof rate === "number" && rate > 0;
			const hasHighlight = HIGHLIGHT_KEYS.some((k) => k in (fm as Record<string, unknown>));
			const stale = now - f.stat.mtime > staleDays * 86400000;
			return {
				path: f.path,
				tags,
				inbound: inbound.get(f.path) ?? 0,
				read: getReadingStatus(this.app, f) === "已读",
				hasRating,
				hasHighlight,
				wordCount: getNoteWordCount(this.app, f),
				createdTs: f.stat.ctime,
				// 只给「仓库全历史变化」用：ctime 被拷贝刷新的库里，它能让曲线回到真实历史（见 KmNote.mtimeTs）
				mtimeTs: f.stat.mtime,
				stale,
			};
		});

		const { overview, cards } = buildDomainCards(notes, { roots: this.kmRoots() });

		// ── 模块 ①：总览数据条（2026-11-02 并入头部卡）──
		// 它本来就是「有底/有边/有圆角」的容器（.vc-km-overview），却没有标题、不能收；
		// 而且这个视图**原本没有可见标题**（.vc-km 是 absolute 铺满），第一眼不知道在看什么。
		// 换成头部卡：卡头给标题 + 4 个关键数（收起后仍看得到），body 放带标签的完整 4 项。
		const rootTips = (this.kmRoots().length ? this.kmRoots() : ["关键词"]).join(" / ");
		const ovItems: Array<[string, string, string]> = [
			["总文档", fmtCount(overview.totalDocs), "全库 markdown 文档数"],
			["总字数", fmtCount(overview.totalWords), "全库字数合计"],
			["分类标签", String(overview.totalKeywordTags), `去重后的分类标签数（标签根「${rootTips}」下的子标签）`],
			["无领域", `${overview.untaggedCount} (${Math.round(overview.untaggedPct * 100)}%)`, "未挂任何分类标签的文档占比"],
		];
		buildHeaderCard(root, {
			cls: "vc-km-headcard",
			icon: "map",
			title: "知识地图",
			summary: {
				text: `${fmtCount(overview.totalDocs)} 文档 · ${fmtCount(overview.totalWords)} 字 · ${overview.totalKeywordTags} 标签 · 无领域 ${Math.round(overview.untaggedPct * 100)}%`,
				title: "口径：全库 markdown 文档；分类标签取自标签根下的子标签",
			},
			collapsed: isHeadCollapsed(this.plugin, "knowledgeMap"),
			onToggleCollapsed: (c) => setHeadCollapsed(this.plugin, "knowledgeMap", c),
			bodyCls: "vc-km-ovbody",
			buildBody: (body) => {
				const strip = body.createDiv({ cls: "vc-km-ov-items" });
				for (const [label, val, tip] of ovItems) {
					const it = strip.createDiv({ cls: "vc-km-ov-item", attr: { title: tip } });
					it.createSpan({ cls: "vc-km-ov-label", text: label });
					it.createSpan({ cls: "vc-km-ov-val", text: val });
				}
			},
		});

		// ── 模块 ①.5：仓库全历史变化（累计折线：文件数 / 字数，2026-10-30 新功能）──
		// 放在领域卡之前：它只依赖「创建时间 + 字数」，**不依赖领域标签** ——
		// 刚建库、还没打标签的人也看得到仓库成长（下面没有标签时的空态早退就盖不到它了）。
		this.renderRepoHistory(root, notes);

		// ── 模块 ② + ④：领域集合卡（含「无领域」）+ 生命周期堆叠条 + 趋势线 ──
		if (cards.every((c) => c.docCount === 0)) {
			root.appendChild(
				buildEmptyState({
					icon: "map",
					text: "还没有分类标签：在设置「🗺️ 知识地图」里填好你的标签根（如「文章」），并在笔记 frontmatter 或正文写「<根>/领域/关键词」（如「文章/政治/宪法」），这里就会按领域聚合成地图。",
				}),
			);
			return;
		}

		// ── 模块 ②.5：知识矩形树图（领域 → 关键词两层，点方块弹文件列表，2026-10-16）──
		this.renderTreemap(root, cards, notes);

		// ── 模块 ③：领域占比图表（全库整体分布，一眼看清质量集中在哪）──
		this.renderShareChart(root, cards);

		// ── 模块 ③.5：各领域笔记增长（多重折线，2026-10-14）──
		this.renderDomainGrowth(root, cards);

		// ── 模块 ④：领域生命周期汇总（全库 5 阶段 + 图例，让生命周期显性化）──
		this.renderLifecycleSummary(root, notes);

		// ── 模块 ② + ④：领域集合卡 + 生命周期 ──
		// 每次渲染都重建 DOM：旧面板元素全部失效，分页状态 Map 一并清掉（防泄漏）
		this.kmFilePanels.clear();
		const grid = root.createDiv({ cls: "vc-km-grid" });
		for (const card of cards) {
			grid.appendChild(this.renderDomainCard(card, notes));
		}

		// ── 模块 ⑤：关键词共现 TOP N（揭示未被标签表达的隐含关联 / 跨域桥梁）──
		this.renderCooccurrence(root, notes);

		// ── 模块 ⑥：关键词词云（第 2 层）+ 月度时间轴 ──
		this.renderCloud(root, notes);
	}

	/**
	 * 模块 ③.5：各领域笔记增长 —— 多重折线图（一线一领域，X 轴月份）。
	 *
	 * 用户 2026-10-14：「想看各个领域的笔记增长情况」。数据零额外成本：
	 * `DomainCard.monthly` 就是每个领域的月度新建序列（core 已算好）。
	 *
	 * 三个必须守住的设计（否则是 bug 不是特性）：
	 *  ① **月份轴对齐补零**：各领域只含有数据的月份，不对齐画出来线是错位的
	 *     （core/buildDomainGrowthSeries 负责）；
	 *  ② **Top N + 其他合并**：领域可能 20+，全画是意大利面条。与占比图同一阈值
	 *     （SHARE_MAX_SEGMENTS），其余合并成一条「其他 N 个领域」；
	 *  ③ **颜色与领域卡同源**（kmColor），模块间不跳色。
	 * 图例开关 / 增量累计切换都在图表组件内部完成，不触发本视图重渲染
	 * （本视图每次 refresh 都全库扫一遍，能不让用户等就不让）。
	 */
	private renderDomainGrowth(root: HTMLElement, cards: DomainCard[]): void {
		const named = cards
			.filter((c) => c.docCount > 0 && !c.untagged)
			.sort((a, b) => b.docCount - a.docCount);
		if (named.length < 2) return; // 0/1 个领域时折线图没有信息量，不占版面
		const top = named.slice(0, SHARE_MAX_SEGMENTS);
		const rest = named.slice(SHARE_MAX_SEGMENTS);
		const merged = top.map((c) => ({
			key: c.key,
			display: c.display,
			docCount: c.docCount,
			monthly: c.monthly,
		}));
		if (rest.length > 0) {
			// 其余领域按月求和，合并成一条「其他 N 个领域」
			const byMonth = new Map<string, number>();
			for (const c of rest) {
				for (const m of c.monthly) byMonth.set(m.month, (byMonth.get(m.month) ?? 0) + m.count);
			}
			merged.push({
				key: "__other__",
				display: `其他 ${rest.length} 个领域`,
				docCount: rest.reduce((s, c) => s + c.docCount, 0),
				monthly: [...byMonth.entries()]
					.map(([month, count]) => ({ month, count }))
					.sort((a, b) => a.month.localeCompare(b.month)),
			});
		}
		const result = buildDomainGrowthSeries(merged, this.kmGrowthMode);
		for (const s of result.series) {
			const c = cards.find((x) => x.key === s.key);
			s.color = c ? kmColor(c) : "var(--text-faint)";
		}
		const sec = root.createDiv({ cls: "vc-km-growth-sec" });
		sec.appendChild(
			buildKmDomainGrowthChart(result, {
				isMobile: Platform.isMobile,
				mode: this.kmGrowthMode,
				onModeChange: (m) => {
					this.kmGrowthMode = m;
					void this.plugin.saveSettings();
				},
			}),
		);
	}

	/**
	 * 模块 ①.5：仓库全历史变化（2026-10-30 新功能）。
	 *
	 * 规格：`WorkBuddy产出/新仓库变动插件设计/仓库全历史变化-功能规格.md`（P1）。
	 * 一条累计折线 + 年/月下钻 + 文件数/字数切换 + 下钻摘要卡。数据全部来自已算好的 `notes`：
	 * 文件数用 `createdTs`（**精确**），字数按创建日归集（**近似**，口径写死在卡片副标题里）。
	 * 切换度量与下钻都在组件内部完成，不触发本视图重渲染 —— 本视图每次 refresh 都要全库扫一遍。
	 */
	private renderRepoHistory(root: HTMLElement, notes: KmNote[]): void {
		if (notes.length === 0) return;
		const data = buildRepoHistoryData(notes, { roots: this.kmRoots() });
		// 全都没有创建时间（索引异常）时不画一张全 0 的图，省得用户以为仓库是空的
		if (data.totalFiles === 0) return;
		const sec = root.createDiv({ cls: "vc-km-repo-history-sec" });
		sec.appendChild(
			buildRepoHistoryCard(data, {
				isMobile: Platform.isMobile,
				onOpenPanel: () => void this.plugin.activateView(PANEL_VIEW_TYPE, "right").catch(() => {}),
				onOpenNote: (p) => void this.app.workspace.openLinkText(p, "/", false).catch(() => {}),
				// P2：Top 笔记点开 = 版本历史并定位到「它出现在这段时间」的版本
				onOpenNoteVersion: (p, ts) => this.openNoteVersionAt(p, ts),
			}),
		);
	}

	/**
	 * 打开某篇笔记的版本历史，并定位到**最接近 `ts`** 的那个版本（P2「Top 文件跳转版本」）。
	 *
	 * 为什么要按时间找而不是按版本号：摘要卡里的 Top3 是「本期新建的笔记」，
	 * 它在那一刻可能还没有版本号（快照索引里 versionNo 可能缺）；按时间取最近的一条最稳。
	 * 拿不到历史（后端未就绪 / git 模式下该文件无记录）就退化成普通打开文件，不要报错。
	 */
	private openNoteVersionAt(path: string, ts: number): void {
		const src = this.plugin.changeSource;
		if (!src) {
			void this.app.workspace.openLinkText(path, "/", false).catch(() => {});
			return;
		}
		void (async () => {
			try {
				const history = await src.getFileHistory(path);
				const versions = history.versions ?? [];
				if (versions.length === 0) {
					await this.app.workspace.openLinkText(path, "/", false);
					return;
				}
				let best: (typeof versions)[number] | null = null;
				let bestDelta = Number.POSITIVE_INFINITY;
				for (const v of versions) {
					const t = Date.parse(v.timestamp);
					if (!Number.isFinite(t)) continue;
					const d = Math.abs(t - ts);
					if (d < bestDelta) {
						bestDelta = d;
						best = v;
					}
				}
				if (!best) {
					await this.app.workspace.openLinkText(path, "/", false);
					return;
				}
				// BUG-06：最近 ≠ 对应。若最接近的快照离所选时间点超过 7 天，
				// 直接打开它会让用户以为"这就是那天的版本"。改为打开当前文件并明示偏差。
				const MAX_VERSION_DELTA_MS = 7 * 24 * 60 * 60 * 1000;
				if (bestDelta > MAX_VERSION_DELTA_MS) {
					const near = new Date(Date.parse(best.timestamp));
					const nearLabel = Number.isNaN(near.getTime())
						? String(best.timestamp)
						: `${near.getFullYear()}-${String(near.getMonth() + 1).padStart(2, "0")}-${String(near.getDate()).padStart(2, "0")}`;
					new Notice(`该时间点无快照，显示当前版本（最接近记录为 ${nearLabel}）`);
					await this.app.workspace.openLinkText(path, "/", false);
					return;
				}
				new FileHistoryModal(this.app, src, path, this.plugin.store, best.ref, this.plugin).open();
			} catch {
				void this.app.workspace.openLinkText(path, "/", false).catch(() => {});
			}
		})();
	}

	/**
	 * 模块 ②.5：知识矩形树图（2026-10-16，用户需求）。
	 * 领域 → 关键词两层嵌套；面积按篇数/字数；点关键词块弹该关键词文件列表，
	 * 点领域块弹该领域全部文件。数据全部来自已算好的领域卡，零额外全库扫描。
	 */
	private renderTreemap(root: HTMLElement, cards: DomainCard[], notes: KmNote[]): void {
		const nodes = buildKmTreemap(cards);
		if (nodes.length === 0) return; // 全库无分类标签时上面已有整幅空态，这里不重复占版面
		root.appendChild(
			buildKmTreemapView(nodes, {
				sizeBy: this.kmTreemapSizeBy,
				onSizeByChange: (v) => {
					this.kmTreemapSizeBy = v;
				},
				onNodeClick: (node) => this.openKmNodeFiles(node, notes),
				hueOf: (node) =>
					node.untagged || node.merged ? null : kmHue(node.domainKey ?? node.key),
			}),
		);
	}

	/**
	 * 树图方块 → 文件列表弹窗。
	 * 过滤口径与领域卡/关键词行完全一致（标签重叠语义：多领域按归属各计一次）：
	 * keywordKey 命中 = 该领域下该关键词；仅 domainKey = 该领域全部；
	 * `__untagged__` = 无任何分类标签的文件。
	 */
	private openKmNodeFiles(node: KmTreemapNode, notes: KmNote[]): void {
		const roots = this.kmRoots();
		const entries: KmFileEntry[] = [];
		for (const note of notes) {
			const f = this.app.vault.getAbstractFileByPath(note.path);
			if (!(f instanceof TFile)) continue;
			if (node.domainKey === "__untagged__") {
				if (filterKeywordTags(note.tags, roots).length > 0) continue;
			} else if (node.keywordKey) {
				const hit = note.tags.some(
					(t) =>
						domainOf(t, roots)?.toLowerCase() === node.domainKey &&
						(keywordOf(t, roots)?.toLowerCase() ?? "") === node.keywordKey,
				);
				if (!hit) continue;
			} else if (node.domainKey) {
				const hit = note.tags.some((t) => domainOf(t, roots)?.toLowerCase() === node.domainKey);
				if (!hit) continue;
			} else {
				continue; // 「其他 N 个领域」合并块不挂点击，防御
			}
			entries.push({ f, note });
		}
		const title =
			node.keywordKey && node.domainDisplay ? `${node.domainDisplay} › ${node.display}` : node.display;
		const words = entries.reduce((s, e) => s + e.note.wordCount, 0);
		new KmFileListModal(
			this.app,
			title,
			`${entries.length} 篇 · ${fmtCount(words)} 字 · 点击行打开文件`,
			(body) => this.renderKmFileList(body, entries),
		).open();
	}

	/**
	 * 模块 ③：全库领域占比 —— 环形图 + 横向排行条。
	 * 环形图直接画前 N 个领域（其余并入「其他」）；排行给出每单位篇数与占比。
	 * 「无领域」不画进环（否则一整圈灰无信息），单独在排行末位单列。
	 * 多领域重叠（一篇挂多领域）按归属各计一次，环段按「各单位文档数之和」归一，
	 * 排行百分比仍以全库文档数为分母。
	 */
	private renderShareChart(root: HTMLElement, cards: DomainCard[]): void {
		const named = cards.filter((c) => c.docCount > 0 && !c.untagged);
		const untagged = cards.find((c) => c.untagged);
		if (named.length === 0 && (!untagged || untagged.docCount === 0)) return;
		const sum = named.reduce((s, c) => s + c.docCount, 0);

		const sec = root.createDiv({ cls: "vc-km-share" });
		const head = sec.createDiv({ cls: "vc-km-share-head" });
		head.createSpan({ cls: "vc-km-share-title", text: "领域占比" });
		head.createSpan({
			cls: "vc-km-share-sub",
			text: "全库分布（多领域重叠计）",
			attr: { title: "一条笔记挂多个领域时，会在各领域各计一次（标签重叠语义）" },
		});

		const bodyWrap = sec.createDiv({ cls: "vc-km-share-body" });

		// ── 环形图（SVG donut，stroke-dasharray 画段）──
		if (named.length > 0 && sum > 0) {
			const segs = named.slice(0, SHARE_MAX_SEGMENTS);
			const rest = named.slice(SHARE_MAX_SEGMENTS);
			const parts: Array<{ color: string; frac: number; title: string }> = segs.map((c) => ({
				color: kmColor(c),
				frac: c.docCount / sum,
				title: `${c.display}：${c.docCount} 篇（占全库 ${Math.round(c.pct * 100)}%）`,
			}));
			if (rest.length) {
				const restN = rest.reduce((s, c) => s + c.docCount, 0);
				parts.push({
					color: "var(--text-faint)",
					frac: restN / sum,
					title: `其他 ${rest.length} 个领域，合计 ${restN} 篇`,
				});
			}
			const NS = "http://www.w3.org/2000/svg";
			const R = 54;
			const CIRC = 2 * Math.PI * R;
			const donut = bodyWrap.createDiv({ cls: "vc-km-donut" });
			const svg = document.createElementNS(NS, "svg");
			svg.setAttribute("viewBox", "0 0 140 140");
			svg.setAttribute("class", "vc-km-donut-svg");
			const bg = document.createElementNS(NS, "circle");
			bg.setAttribute("cx", "70");
			bg.setAttribute("cy", "70");
			bg.setAttribute("r", String(R));
			bg.setAttribute("fill", "none");
			bg.setAttribute("stroke", "var(--background-modifier-border)");
			bg.setAttribute("stroke-width", "18");
			svg.appendChild(bg);
			let acc = 0;
			for (const p of parts) {
				const arc = document.createElementNS(NS, "circle");
				arc.setAttribute("cx", "70");
				arc.setAttribute("cy", "70");
				arc.setAttribute("r", String(R));
				arc.setAttribute("fill", "none");
				arc.setAttribute("stroke", p.color);
				arc.setAttribute("stroke-width", "18");
				arc.setAttribute("stroke-dasharray", `${(p.frac * CIRC).toFixed(2)} ${CIRC.toFixed(2)}`);
				arc.setAttribute("stroke-dashoffset", `${(-acc * CIRC).toFixed(2)}`);
				arc.setAttribute("transform", "rotate(-90 70 70)");
				const ttl = document.createElementNS(NS, "title");
				ttl.textContent = p.title;
				arc.appendChild(ttl);
				svg.appendChild(arc);
				acc += p.frac;
			}
			donut.appendChild(svg);
			const center = donut.createDiv({ cls: "vc-km-donut-center" });
			center.createDiv({ cls: "vc-km-donut-num", text: String(named.length) });
			center.createDiv({ cls: "vc-km-donut-cap", text: "个领域" });
		}

		// ── 横向排行条 ──
		const rank = bodyWrap.createDiv({ cls: "vc-km-rank" });
		const rankMax = Math.max(1, ...named.map((c) => c.docCount), untagged ? untagged.docCount : 0);
		for (const c of named) {
			const row = rank.createDiv({ cls: "vc-km-rank-row" });
			const dot = row.createSpan({ cls: "vc-km-rank-dot" });
			dot.style.background = kmColor(c);
			row.createSpan({ cls: "vc-km-rank-name", text: c.display });
			const track = row.createSpan({ cls: "vc-km-rank-track" });
			const fill = track.createSpan({ cls: "vc-km-rank-fill" });
			fill.style.width = `${((c.docCount / rankMax) * 100).toFixed(1)}%`;
			fill.style.background = kmColor(c);
			row.createSpan({ cls: "vc-km-rank-n", text: `${fmtCount(c.docCount)}` });
			row.createSpan({ cls: "vc-km-rank-pct", text: `${Math.round(c.pct * 100)}%` });
			row.setAttribute("title", `${c.display}：${c.docCount} 篇 · ${fmtCount(c.wordCount)} 字`);
		}
		if (untagged && untagged.docCount > 0) {
			const row = rank.createDiv({ cls: "vc-km-rank-row vc-km-rank-row-untagged" });
			const dot = row.createSpan({ cls: "vc-km-rank-dot" });
			dot.style.background = "var(--text-faint)";
			row.createSpan({ cls: "vc-km-rank-name", text: "无领域" });
			const track = row.createSpan({ cls: "vc-km-rank-track" });
			const fill = track.createSpan({ cls: "vc-km-rank-fill" });
			fill.style.width = `${((untagged.docCount / rankMax) * 100).toFixed(1)}%`;
			fill.style.background = "var(--text-faint)";
			row.createSpan({ cls: "vc-km-rank-n", text: `${fmtCount(untagged.docCount)}` });
			row.createSpan({ cls: "vc-km-rank-pct", text: `${Math.round(untagged.pct * 100)}%` });
			row.setAttribute("title", `无领域：${untagged.docCount} 篇（未挂任何分类标签）`);
		}
	}

	/**
	 * 模块 ④：领域生命周期汇总 —— 全库 5 阶段（采集/归类/消化/产出/陈旧）横条 + 图例 + 数值。
	 * 直接从笔记实时分类（口径与领域卡一致），把「生命周期」显性化，不再只藏在领域卡里。
	 */
	private renderLifecycleSummary(root: HTMLElement, notes: KmNote[]): void {
		const counts: Record<Stage, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
		let total = 0;
		for (const n of notes) {
			counts[classifyStage(n)]++;
			total++;
		}
		if (total === 0) return;

		const sec = root.createDiv({ cls: "vc-km-life" });
		const head = sec.createDiv({ cls: "vc-km-life-head" });
		head.createSpan({ cls: "vc-km-life-title", text: "领域生命周期" });
		head.createSpan({
			cls: "vc-km-life-sub",
			text: "全库 5 阶段分布（每篇仅归一个）",
			attr: {
				title:
					"产出=入链≥2；消化=已读/评分/划线任一；归类=有分类标签；采集=无分类标签；陈旧=未产出未消化的陈年笔记",
			},
		});

		// 图例（阶段名 + 颜色）
		const legend = sec.createDiv({ cls: "vc-km-life-legend" });
		for (const s of [1, 2, 3, 4, 5] as Stage[]) {
			const it = legend.createSpan({ cls: "vc-km-life-legend-item" });
			const dot = it.createSpan({ cls: "vc-km-life-dot" });
			dot.style.background = STAGE_COLORS[s];
			it.createSpan({ text: STAGE_NAMES[s] });
		}

		// 全库横条
		const bar = sec.createDiv({ cls: "vc-km-life-bar" });
		for (const s of [1, 2, 3, 4, 5] as Stage[]) {
			const n = counts[s];
			if (!n) continue;
			const seg = bar.createDiv({ cls: "vc-km-life-seg" });
			seg.style.width = `${((n / total) * 100).toFixed(2)}%`;
			seg.style.background = STAGE_COLORS[s];
			seg.setAttribute("title", `${STAGE_NAMES[s]} ${n}（${Math.round((n / total) * 100)}%）`);
		}

		// 数值行（阶段名 + 篇数 + 占比）
		const nums = sec.createDiv({ cls: "vc-km-life-nums" });
		for (const s of [1, 2, 3, 4, 5] as Stage[]) {
			const it = nums.createSpan({ cls: "vc-km-life-num" });
			const dot = it.createSpan({ cls: "vc-km-life-dot" });
			dot.style.background = STAGE_COLORS[s];
			it.createSpan({ cls: "vc-km-life-num-name", text: STAGE_NAMES[s] });
			it.createSpan({
				cls: "vc-km-life-num-val",
				text: `${fmtCount(counts[s])} · ${Math.round((counts[s] / total) * 100)}%`,
			});
		}
	}

	/** 词云当前选中的月份（null=全部）；跨重渲染保留。 */
	private cloudMonth: string | null = null;

	/**
	 * 模块 ⑥：关键词词云（领域下第 2 层）+ 月度时间轴。
	 * 字号＝涉及文档数（min–max 线性映射 12–30px），颜色＝所属领域哈希色相。
	 * 时间轴按「笔记创建月份」聚合：‹ › 步进月份，下拉可直接跳，「全部月份」看全库。
	 * 切月份只重绘词云本体，不重跑全库扫描。
	 */
	private renderCloud(root: HTMLElement, notes: KmNote[]): void {
		const months = keywordMonths(notes, this.kmRoots());
		const sec = root.createDiv({ cls: "vc-km-cloud" });
		const head = sec.createDiv({ cls: "vc-km-cloud-head" });
		head.createSpan({ cls: "vc-km-cloud-title", text: "关键词词云" });
		head.createSpan({
			cls: "vc-km-cloud-sub",
			text: "领域下第 2 层关键词 · 字号＝文档数 · 颜色＝领域（螺旋云布局）",
			attr: { title: "按笔记创建月份聚合；字号随文档数对数增长；点击词可跳转全局搜索该标签" },
		});
		if (months.length === 0) {
			sec.appendChild(
				buildEmptyState({
					icon: "cloud",
					text: "暂无关键词词云",
					sub: "给笔记挂「根/领域/关键词」标签后，这里按文档数生成，可按月查看。",
					compact: true,
				}),
			);
			return;
		}
		if (this.cloudMonth && !months.includes(this.cloudMonth)) this.cloudMonth = null;

		// 时间轴：[全部月份, ...months] 循环步进
		const seq: Array<string | null> = [null, ...months];
		const tl = sec.createDiv({ cls: "vc-km-cloud-timeline" });
		const prevBtn = tl.createEl("button", { cls: "vc-km-cloud-nav", text: "‹" });
		prevBtn.setAttribute("aria-label", "上一个月份");
		const sel = tl.createEl("select", { cls: "vc-km-cloud-month" }) as HTMLSelectElement;
		sel.setAttribute("aria-label", "选择月份");
		for (const m of seq) {
			const o = sel.createEl("option");
			o.value = m ?? "";
			o.text = m ? fmtMonth(m) : "全部月份";
		}
		const nextBtn = tl.createEl("button", { cls: "vc-km-cloud-nav", text: "›" });
		nextBtn.setAttribute("aria-label", "下一个月份");
		const body = sec.createDiv({ cls: "vc-km-cloud-body" });

		const draw = () => {
			sel.value = this.cloudMonth ?? "";
			const items: KeywordCloudItem[] = computeKeywordCloud(notes, this.cloudMonth, this.kmRoots());
			body.empty();
			if (items.length === 0) {
				body.appendChild(
					buildEmptyState({
						icon: "calendar-x",
						text: "该月份没有分类标签的笔记",
						compact: true,
					}),
				);
				return;
			}
			body.addClass("vc-km-cloud-words");
			// 只取文档数最高的前 N 个词，避免螺旋放置退化为 O(n²) 卡顿
			const top = items.slice(0, 120);
			// 字号梯度：文档数 → 13–46px（对数缓动，避免极值把其余压扁）
			const max = Math.max(...top.map((i) => i.docCount));
			const min = Math.min(...top.map((i) => i.docCount));
			const lo = Math.log(Math.max(1, min));
			const hi = Math.log(Math.max(2, max));
			const span = hi - lo;
			const measured = top
				.map((it) => {
					const t = span <= 0 ? 0.5 : (Math.log(Math.max(1, it.docCount)) - lo) / span;
					return { it, size: 13 + t * 33 };
				})
				.sort((a, b) => b.it.docCount - a.it.docCount);
			// 阿基米德螺线放置：大词先占中心，逐个避让已放置词
			const W = Math.max(320, body.clientWidth || body.offsetWidth || 640);
			const H = 300;
			body.style.height = `${H}px`;
			const cx = W / 2;
			const cy = H / 2;
			const placed: Array<{ x: number; y: number; w: number; h: number }> = [];
			for (const m of measured) {
				const el = body.createSpan({ cls: "vc-km-cloud-word", text: m.it.display });
				el.style.fontSize = `${m.size.toFixed(1)}px`;
				el.style.color = m.it.domain ? `hsl(${kmHue(m.it.domain)} 45% 40%)` : "var(--text-muted)";
				el.setAttribute(
					"title",
					`${m.it.docCount} 篇 · ${fmtCount(m.it.wordCount)} 字` +
						(m.it.domain ? ` · 领域：${m.it.domain}` : "") +
						"\n点击搜索该标签",
				);
				el.addEventListener("click", () => this.searchTag(m.it.tag));
				const w = el.offsetWidth || m.size * m.it.display.length;
				const h = el.offsetHeight || m.size * 1.3;
				let px = cx - w / 2;
				let py = cy - h / 2;
				if (placed.length > 0) {
					let ok = false;
					for (let t = 0; t < 46 && !ok; t += 0.42) {
						const r = 5.5 * t;
						const ang = t * 1.7;
						const x = cx + r * Math.cos(ang) - w / 2;
						const y = cy + r * Math.sin(ang) * 0.62 - h / 2;
						const clash = placed.some(
							(p) => x < p.x + p.w + 4 && x + w + 4 > p.x && y < p.y + p.h + 2 && y + h + 2 > p.y,
						);
						if (!clash && x > 2 && y > 2 && x + w < W - 2 && y + h < H - 2) {
							px = x;
							py = y;
							ok = true;
						}
					}
					if (!ok) {
						px = 2 + Math.random() * Math.max(1, W - w - 4);
						py = 2 + Math.random() * Math.max(1, H - h - 4);
					}
				}
				el.style.position = "absolute";
				el.style.left = `${px.toFixed(1)}px`;
				el.style.top = `${py.toFixed(1)}px`;
				placed.push({ x: px, y: py, w, h });
			}
		};
		const step = (dir: 1 | -1) => {
			const i = seq.findIndex((m) => m === this.cloudMonth);
			this.cloudMonth = seq[(i + dir + seq.length) % seq.length] ?? null;
			draw();
		};
		prevBtn.addEventListener("click", () => step(-1));
		nextBtn.addEventListener("click", () => step(1));
		sel.addEventListener("change", () => {
			this.cloudMonth = sel.value || null;
			draw();
		});
		draw();
	}

	/** 词云点击：跳转全局搜索该完整标签（旧版无 internalPlugins API 时静默忽略）。 */
	private searchTag(tag: string): void {
		try {
			const ip = (
				this.app as unknown as {
					internalPlugins?: {
						getPluginById?: (id: string) => {
							instance?: { openGlobalSearch?: (q: string) => void };
						};
					};
				}
			).internalPlugins;
			ip?.getPluginById?.("global-search")?.instance?.openGlobalSearch?.(`tag:#${tag}`);
		} catch (e) {
		  /* 无全局搜索 API 时忽略 */
		  swallow('views/knowledge-map-view:silent', e)
		}
	}

	/** 模块 ⑤：关键词共现 TOP N 列表（同篇共现），跨域对额外标注。 */
	private renderCooccurrence(root: HTMLElement, notes: KmNote[]): void {
		const pairs: KeywordCoPair[] = computeKeywordCooccurrence(notes, 20, 2, this.kmRoots());
		const sec = root.createDiv({ cls: "vc-km-cooc" });
		const head = sec.createDiv({ cls: "vc-km-cooc-head" });
		head.createSpan({ cls: "vc-km-cooc-title", text: "关键词共现 TOP" });
		head.createSpan({
			cls: "vc-km-cooc-sub",
			text: "同一篇里同时出现（≥2 篇），揭示隐含关联",
			attr: { title: "统计同一篇笔记里同时出现的第 2 层关键词对；≥2 篇才算形成模式" },
		});
		if (pairs.length === 0) {
			sec.appendChild(
				buildEmptyState({
					icon: "git-compare",
					text: "暂无共现 ≥2 篇的关键词对",
					sub: "同一篇里同时挂两个关键词，≥2 篇后这里会显示常一起出现的组合。",
					compact: true,
				}),
			);
			return;
		}
		const list = sec.createDiv({ cls: "vc-km-cooc-list" });
		for (const p of pairs) {
			const item = list.createDiv({ cls: "vc-km-cooc-item" });
			const row = item.createDiv({ cls: "vc-km-cooc-row" });
			const caret = row.createSpan({ cls: "vc-km-cooc-caret", text: "▸" });
			const cross = p.domainA && p.domainB && p.domainA !== p.domainB;
			row.createSpan({ cls: "vc-km-cooc-a", text: p.a });
			row.createSpan({ cls: "vc-km-cooc-x", text: "×" });
			row.createSpan({ cls: "vc-km-cooc-b", text: p.b });
			if (cross) {
				const tag = row.createSpan({ cls: "vc-km-cooc-cross", text: "跨域" });
				tag.setAttribute("title", `跨领域：${p.domainA} × ${p.domainB}`);
			}
			row.createSpan({ cls: "vc-km-cooc-n", text: `${p.count} 篇` });
			row.setAttribute(
				"title",
				`${p.a}${p.domainA ? `（${p.domainA}）` : ""} 与 ${p.b}${p.domainB ? `（${p.domainB}）` : ""} 在同一篇共现 ${p.count} 篇（点击展开这些笔记）`,
			);

			// 下钻：点击行 → 懒加载「同时含这两个关键词」的笔记列表
			const panel = item.createDiv({ cls: "vc-km-cooc-files" });
			panel.style.display = "none";
			row.addEventListener("click", () => {
				const open = panel.style.display !== "none";
				if (!open && panel.childElementCount === 0) {
					this.fillCooccurringFiles(panel, notes, p);
				}
				panel.style.display = open ? "none" : "";
				caret.textContent = open ? "▸" : "▾";
			});
		}
	}

	/** 填充某个共现对「同时含两关键词」的笔记列表（点文件打开）。 */
	private fillCooccurringFiles(panel: HTMLElement, notes: KmNote[], pair: KeywordCoPair): void {
		const paths = notesCooccurring(notes, pair.a, pair.b, this.kmRoots());
		const byPath = new Map(notes.map((n) => [n.path, n]));
		const entries: KmFileEntry[] = [];
		for (const p of paths) {
			const f = this.app.vault.getAbstractFileByPath(p);
			const note = byPath.get(p);
			if (f instanceof TFile && note) entries.push({ f, note });
		}
		this.renderKmFileList(panel, entries);
	}

	/** 单张领域卡：stats + 生命周期条 + 趋势 + 下钻（关键词 → 文件）。 */
	private renderDomainCard(card: DomainCard, notes: KmNote[]): HTMLElement {
		const el = document.createElement("div");
		el.className = "vc-km-card" + (card.untagged ? " vc-km-card-untagged" : "");

		// 头部：领域名（accent）+ 占比
		const head = el.createDiv({ cls: "vc-km-card-head" });
		head.createSpan({ cls: "vc-km-card-name", text: card.display });
		head.createSpan({ cls: "vc-km-card-pct", text: `${Math.round(card.pct * 100)}%` });
		const trend = head.createSpan({
			cls:
				"vc-km-trend vc-km-trend-" + card.trend,
			text: TREND_TEXT[card.trend],
			attr: {
				title:
					"按「创建月份」的月度篇数做线性趋势：" +
					(card.trend === "up"
						? "近期新增多于早期 —— 这个领域正在成长（新宠）。"
						: card.trend === "down"
							? "近期新增少于早期 —— 新笔记在变少，可能正在衰老（但已消化/产出的存量仍有价值）。"
							: "新增节奏大致持平。") +
					"\n鼠标悬停生命周期条可看各阶段篇数分布。",
			},
		});

		// 分割线
		el.createDiv({ cls: "vc-km-divider" });

		// 底部：总文档数 · 总字数 · 总标签（关键词数）
		const foot = el.createDiv({ cls: "vc-km-card-foot" });
		foot.createSpan({ cls: "vc-km-stat", attr: { title: "该领域文档数（含子关键词，按篇去重）" }, text: `${fmtCount(card.docCount)} 文档` });
		foot.createSpan({ cls: "vc-km-stat", attr: { title: "该领域总字数" }, text: `${fmtCount(card.wordCount)} 字` });
		foot.createSpan({ cls: "vc-km-stat", attr: { title: "该领域下出现的关键词（第2层）去重数" }, text: `${card.keywordCount} 标签` });

		// 生命周期堆叠条
		const total = card.docCount;
		this.renderLifecycleBar(el, card.stageCounts, total, card.dominantStage);

		// 下钻：点击卡 → 展开下一层级关键词
		const kwPanel = el.createDiv({ cls: "vc-km-kw-panel" });
		kwPanel.style.display = this.expandedDomains.has(card.key) ? "" : "none";
		for (const kw of card.keywords) {
			kwPanel.appendChild(this.renderKeywordRow(card.key, kw, notes));
		}
		// 2026-11-27：领域直属文件（只有第 1 层领域、无第 2 层关键词）此前在领域卡下完全不可见——
		// 数据层把它们计入领域 docCount，但 renderKeywordFiles 只认 kwKey，UI 只渲染关键词行。
		// 这里补一个「领域直属」分组，复用已算好的 notes + renderKmFileList，零额外全库扫描。
		if (!card.untagged) {
			const roots = this.kmRoots();
			const direct: KmFileEntry[] = [];
			for (const note of notes) {
				const hasKw = note.tags.some(
					(t) =>
						domainOf(t, roots)?.toLowerCase() === card.key &&
						!!keywordOf(t, roots),
				);
				if (hasKw) continue;
				const inDomain = note.tags.some(
					(t) => domainOf(t, roots)?.toLowerCase() === card.key,
				);
				if (!inDomain) continue;
				const f = this.app.vault.getAbstractFileByPath(note.path);
				if (f instanceof TFile) direct.push({ f, note });
			}
			if (direct.length) {
				// renderKmFileList 会 empty(panel)，必须给它独立的子容器，不能传 kwPanel 本身
				const directPanel = kwPanel.createDiv({ cls: "vc-km-direct-panel" });
				const directHead = directPanel.createDiv({ cls: "vc-km-direct-head" });
				directHead.createSpan({ text: `领域直属 · ${fmtCount(direct.length)} 篇` });
				directHead.setAttribute(
					"title",
					"只有第 1 层领域标签、没有第 2 层关键词的文件（原先在领域卡下看不到）",
				);
				const directList = directPanel.createDiv({ cls: "vc-km-direct-list" });
				this.renderKmFileList(directList, direct);
			} else if (card.keywords.length === 0) {
				kwPanel.appendChild(buildEmptyState({ icon: "tags", text: "该领域暂无第 2 层关键词", compact: true }));
			}
		}
		// 「无领域」卡也允许展开看其文件
		if (card.untagged) {
			this.renderUntaggedFiles(kwPanel, notes);
		}

		el.addEventListener("click", (e) => {
			if ((e.target as HTMLElement).closest(".vc-km-file")) return; // 文件行单独处理
			const nowOpen = this.expandedDomains.has(card.key);
			if (nowOpen) this.expandedDomains.delete(card.key);
			else this.expandedDomains.add(card.key);
			kwPanel.style.display = nowOpen ? "none" : "";
		});

		return el;
	}

	private renderKeywordRow(
		domainKey: string,
		kw: DomainCard["keywords"][number],
		notes: KmNote[],
	): HTMLElement {
		const row = document.createElement("div");
		row.className = "vc-km-kw-row";
		const name = row.createDiv({ cls: "vc-km-kw-name" });
		name.createSpan({ text: kw.display });
		// 子分类也标趋势（用户 2026-10-14：想看「哪些子类在上升、哪些在衰退」）
		name.createSpan({
			cls: "vc-km-trend vc-km-trend-" + kw.trend,
			text: TREND_ICON[kw.trend],
			attr: {
				title:
					"按「创建月份」的趋势：" +
					(kw.trend === "up"
						? "上升（新宠）"
						: kw.trend === "down"
							? "衰退（新增在变少）"
							: "平稳"),
			},
		});
		name.createSpan({ cls: "vc-km-kw-count", text: `${kw.docCount} 篇` });
		this.renderLifecycleBar(row, kw.stageCounts, kw.docCount, kw.dominantStage);

		// 展开到文件
		const filePanel = row.createDiv({ cls: "vc-km-file-panel" });
		filePanel.style.display = this.expandedKeywords.get(domainKey)?.has(kw.keyword) ? "" : "none";
		this.renderKeywordFiles(domainKey, kw.keyword, filePanel, notes);

		row.addEventListener("click", (e) => {
			e.stopPropagation();
			if ((e.target as HTMLElement).closest(".vc-km-file")) return;
			const set = this.expandedKeywords.get(domainKey) ?? new Set<string>();
			const nowOpen = set.has(kw.keyword);
			if (nowOpen) set.delete(kw.keyword);
			else set.add(kw.keyword);
			this.expandedKeywords.set(domainKey, set);
			filePanel.style.display = nowOpen ? "none" : "";
		});
		return row;
	}

	/**
	 * 列出某领域下某关键词的文档（2026-10-14 重写）。
	 *
	 * 两个修复：
	 *  ① **不再每次展开都全库重扫**：旧实现对每个关键词行都跑一遍
	 *     `getMarkdownFiles() + getNoteTags()`（20 领域 × 10 关键词 = 200 次全库扫/渲染）。
	 *     现在直接用 render() 已算好的 notes 过滤，零额外扫描；
	 *  ② 「展开全部 N 篇…」从**死控件**变成真分页：旧代码只 createDiv 一段文字、
	 *     没有点击处理，且第 51 篇起完全不可达（不能搜、不能打开）。
	 */
	private renderKeywordFiles(
		domainKey: string,
		kwKeyLower: string,
		panel: HTMLElement,
		notes: KmNote[],
	): void {
		const roots = this.kmRoots();
		const entries: KmFileEntry[] = [];
		for (const note of notes) {
			const inKw = note.tags.some(
				(t) =>
					domainOf(t, roots)?.toLowerCase() === domainKey &&
					(keywordOf(t, roots)?.toLowerCase() ?? "") === kwKeyLower,
			);
			if (!inKw) continue;
			const f = this.app.vault.getAbstractFileByPath(note.path);
			if (f instanceof TFile) entries.push({ f, note });
		}
		this.renderKmFileList(panel, entries);
	}

	/** 一条文件列表项：文件 + render() 已算好的 KmNote（排序/角标零额外成本）。 */
	private renderKmFileList(panel: HTMLElement, entries: KmFileEntry[]): void {
		panel.empty();
		if (entries.length === 0) {
			panel.appendChild(buildEmptyState({ icon: "file-x", text: "无文件", compact: true }));
			return;
		}
		const st: KmFilePanelState = {
			entries,
			shown: Math.min(KM_FILE_PAGE, entries.length),
			sort: this.kmFileSort,
		};
		this.kmFilePanels.set(panel, st);

		// 工具条：篇数 + 排序（数据都已在手，切换零 IO）
		const bar = panel.createDiv({ cls: "vc-km-file-bar" });
		bar.createSpan({ cls: "vc-km-file-bar-count", text: `${entries.length} 篇` });
		const sortWrap = bar.createSpan({ cls: "vc-km-file-sort" });
		sortWrap.createSpan({ cls: "vc-km-file-sort-label", text: "排序" });
		const sel = sortWrap.createEl("select", { cls: "vc-km-file-sort-sel" });
		sel.setAttribute("aria-label", "文件列表排序");
		const OPTS: Array<[KmFileSort, string]> = [
			["name", "名称"],
			["mtime", "最近修改"],
			["words", "字数"],
			["stage", "生命周期阶段"],
		];
		for (const [v, label] of OPTS) {
			const o = sel.createEl("option", { value: v, text: label });
			if (v === st.sort) o.selected = true;
		}
		sel.addEventListener("change", () => {
			st.sort = sel.value as KmFileSort;
			this.kmFileSort = st.sort;
			this.renderKmFileRows(panel, st);
		});
		sel.addEventListener("click", (e) => e.stopPropagation());

		this.renderKmFileRows(panel, st);
	}

	/** 按当前排序渲染一页文件行 + 「加载更多」（分页按钮，不是死控件）。 */
	private renderKmFileRows(panel: HTMLElement, st: KmFilePanelState): void {
		// 清掉旧列表与旧按钮，保留工具条（第一个子元素）
		const kids = Array.from(panel.children);
		for (const k of kids) {
			if (!k.classList.contains("vc-km-file-bar")) k.remove();
		}
		const sorted = this.kmSortEntries(st.entries, st.sort);
		const list = panel.createDiv({ cls: "vc-km-file-list" });
		for (const e of sorted.slice(0, st.shown)) this.renderKmFileRow(list, e.f, e.note);
		if (st.shown < sorted.length) {
			const more = panel.createEl("button", {
				cls: "vc-km-file-more",
				text: `加载更多（还有 ${sorted.length - st.shown} 篇）`,
			});
			more.setAttribute("type", "button");
			more.addEventListener("click", (e) => {
				e.stopPropagation();
				st.shown = Math.min(st.shown + KM_FILE_PAGE, sorted.length);
				this.renderKmFileRows(panel, st);
			});
		}
	}

	/** 文件列表排序（数据全部来自 KmNote，零 IO）。 */
	private kmSortEntries(entries: KmFileEntry[], sort: KmFileSort): KmFileEntry[] {
		const roots = this.kmRoots();
		const out = [...entries];
		switch (sort) {
			case "mtime":
				out.sort((a, b) => b.f.stat.mtime - a.f.stat.mtime);
				break;
			case "words":
				out.sort((a, b) => b.note.wordCount - a.note.wordCount);
				break;
			case "stage":
				out.sort((a, b) => {
					const sa = classifyStage(a.note, { roots });
					const sb = classifyStage(b.note, { roots });
					return sa - sb || a.f.basename.localeCompare(b.f.basename, "zh");
				});
				break;
			default:
				out.sort((a, b) => a.f.basename.localeCompare(b.f.basename, "zh"));
		}
		return out;
	}

	/**
	 * 知识地图的**文件行**：两行制（用户 2026-10-14）——
	 * 上行 = 名称（可换行完整展示，不再省略号截断）；下行 = 数据（字数 + 修改日期 + 分类标签）。
	 * 点整行打开文件；键盘 Enter/Space 同样可打开（2026-10-14 补可达性）。
	 */
	private renderKmFileRow(panel: HTMLElement, f: TFile, note?: KmNote): void {
		const fr = panel.createDiv({ cls: "vc-km-file" });
		fr.setAttribute("title", f.path);
		// 可达性：原来是纯 div + click，键盘与读屏用户完全无法打开任何一篇
		fr.tabIndex = 0;
		fr.setAttribute("role", "button");
		fr.setAttribute("aria-label", `打开 ${f.basename}`);
		const open = (e: Event): void => {
			e.stopPropagation();
			void this.app.workspace.getLeaf(false).openFile(f);
		};
		fr.addEventListener("click", open);
		fr.addEventListener("keydown", (e) => {
			if (e.key !== "Enter" && e.key !== " ") return;
			e.preventDefault();
			open(e);
		});
		fr.createDiv({ cls: "vc-km-file-name", text: f.basename });
		const meta = fr.createDiv({ cls: "vc-km-file-meta" });
		const words = note ? note.wordCount : getNoteWordCount(this.app, f);
		meta.createSpan({ cls: "vc-km-file-words", text: `${fmtCount(words)} 字` });
		// 修改日期角标（数据在手：f.stat.mtime，零成本；悬停看全）
		const md = new Date(f.stat.mtime);
		const pad = (x: number) => String(x).padStart(2, "0");
		meta.createSpan({
			cls: "vc-km-file-mtime",
			text: `${pad(md.getMonth() + 1)}-${pad(md.getDate())}`,
			attr: { title: `修改于 ${md.getFullYear()}-${pad(md.getMonth() + 1)}-${pad(md.getDate())}` },
		});
		const tags = filterKeywordTags(note ? note.tags : getNoteTags(this.app, f), this.kmRoots());
		if (tags.length) {
			// 只展示分类标签（避免把 #读书笔记 这类普通标签全铺出来）；最多 3 个，完整列表在悬停提示里
			meta.createSpan({
				cls: "vc-km-file-tags",
				text: tags.slice(0, 3).join(" · ") + (tags.length > 3 ? ` +${tags.length - 3}` : ""),
				attr: { title: tags.join("\n") },
			});
		}
	}

	private renderUntaggedFiles(panel: HTMLElement, notes: KmNote[]): void {
		const roots = this.kmRoots();
		const entries: KmFileEntry[] = [];
		for (const note of notes) {
			if (filterKeywordTags(note.tags, roots).length > 0) continue;
			const f = this.app.vault.getAbstractFileByPath(note.path);
			if (f instanceof TFile) entries.push({ f, note });
		}
		this.renderKmFileList(panel, entries);
	}

	/** 「陈旧」判定阈值（天）——与 render() 的口径一致，tooltip 里要展示。 */
	private staleDays(): number {
		const v = (this.plugin.settings as { staleThresholdDays?: number }).staleThresholdDays;
		return typeof v === "number" ? v : 180;
	}

	private renderLifecycleBar(parent: HTMLElement, stageCounts: Record<Stage, number>, total: number, dominant: Stage): void {
		const bar = parent.createDiv({ cls: "vc-km-bar" });
		const track = bar.createDiv({ cls: "vc-km-track" });
		for (const s of [1, 2, 3, 4, 5] as Stage[]) {
			const n = stageCounts[s];
			if (!n) continue;
			const seg = track.createDiv({ cls: "vc-km-seg vc-km-s" + s });
			const pct = total > 0 ? (n / total) * 100 : 0;
			seg.style.width = pct + "%";
			seg.style.background = STAGE_COLORS[s];
			seg.setAttribute("title", `${STAGE_NAMES[s]} ${n}（${total > 0 ? Math.round(pct) : 0}%）`);
		}
		bar.createSpan({
			cls: "vc-km-dominant",
			text: `主导：${STAGE_NAMES[dominant]}`,
			attr: { title: stageExplain(this.staleDays()) },
		});
	}
}
