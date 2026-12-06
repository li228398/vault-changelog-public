import { setEmojiIcon } from "../ui/emoji-icon-map";
// 看板（Dashboard）主视图：10+ 模块竖向排列 ——
// ① 顶栏月份切换 / ② 概览统计 / ③ 写作画像 / ④ 贡献日历 / ⑤ 本月趋势
// ⑥ 日报表 / ⑦ 状态分布 / ⑧ 最活跃文件 / ⑨ 周活跃分布 / ⑩ 近半年对比 / ⑪ 导出中心 / ⑫ 发布到 Git

import { ItemView, Notice, TFile, WorkspaceLeaf, normalizePath, setIcon } from "obsidian";
import type { App } from "obsidian";
import type VaultChangelog from "../main";
import { buildTodayPanel } from "../ui/today-panel";
import { copyTextToClipboard } from "../ui/underline-menu";
import { DayChangesModal } from "../ui/day-changes-modal";
import type {
	ChangeSource,
	DayEntry,
	FileChange,
	StaleResult,
} from "../models";
import { ChangelogStore } from "../store";
import { formatBytes } from "../settings";
import { dateKey, monthKey, todayISO as isoToday } from "../utils/date";
import { countBy, netByDay, sumNet, topEntries } from "../utils/agg";
import { extractStrikethroughs, extractUnderlines } from "../core/underline";
import { buildRepoDigest } from "../core/repo-digest";
import {
	buildCard,
	buildContribCalendar,
	buildDailyReportCard,
	buildFilterCapsule,
	buildInsightContent,
	buildMonthlySuggestions,
	computeMonthlyReminder,
	buildPublishSection,
	buildStats,
	buildStatusDist,
	statusSymbol,
	buildStatusFilterBar,
	buildTopFiles,
	buildTrendChart,
	buildWeekdayDist,
	buildWritingProfile,
	fmtCount,
	injectVcFeatureStyles,
	topFolder,
} from "../ui/components";
import { exportMonthMarkdown, resolveExportLogPath } from "../ui/export";
import { exportChangelogZip, ExportResultModal } from "../ui/export-zip";
import { ExportRecordsModal } from "../ui/export-records-modal";
import { ExportRangeModal, nextDay } from "../ui/export-range-modal";
import { ExportStagingModal } from "../ui/export-staging-modal";
import { confirmAction } from "../ui/confirm";
import {
	exportRangeCSV,
	exportRangeJSON,
	exportAnnualHTML,
	exportChangelogHTML,
	exportStreakICS,
	collectRange,
} from "../ui/export-more";
import { ExportPreviewModal, type ExportPreviewData } from "../ui/export-preview";
import { FileHistoryModal } from "../ui/file-history-modal";
import { ChangelogLogModal } from "../ui/changelog-log-modal";
import { StaleNotesModal } from "../ui/stale-notes-modal";
import {
	collectCaptureItems,
	ensureCaptureSettings,
	normCaptureRoot,
} from "../capture-inbox";
import { CAPTURE_INBOX_VIEW_TYPE } from "./capture-inbox-view";
import { EXPLORER_VIEW_TYPE } from "./changelog-explorer-view";
import { STAGING_VIEW_TYPE } from "./staging-view";
import {
	detectDuplicates,
	summarizeDuplicates,
	type DuplicateCluster,
	type DuplicateDetectStats,
} from "../duplicate-detect";
import { DuplicateFilesModal } from "../ui/duplicate-files-modal";
import {
	buildYearGrowthChart,
	buildYearGrowthDetail,
	computeLiveWords,
	computeYearGrowth,
	type YearGrowthResult,
} from "../ui/year-growth";
import { buildReorgCard } from "../ui/reorg-card";
import { buildLineageEdges, buildRefactorLineage } from "../ui/refactor-lineage";
import { getReadingStatus, getNoteTags, isOverdue, READING_PLAN_FIELD } from "../reading-status";
import { buildKeywordDrift } from "../core/keyword-drift";
import { runReorgWithNotice } from "../reorg-executor";
import { ReorgPreviewModal } from "../ui/reorg-preview-modal";
import {
	buildWordRangeDist,
	calcWordRangeDist,
	WORD_BUCKETS,
} from "../ui/word-range-dist";
import {
	buildHotColdCard,
	gatherHotColdData,
	HotColdFileModal,
	CHANGE_BUCKETS,
	filesInBucket,
	type HotColdFile,
} from "../ui/hot-cold";
import { archiveToColdStorage } from "../commands/archive-cold";
import {
	buildTrendCard,
	gatherWeekTrendData,
	WeeklyTrendModal,
} from "../ui/change-trend";
import {
	buildRecentActiveFiles,
	calcRecentFiles,
} from "../ui/recent-files";
import {
	buildTreemap,
	buildTreemapTree,
} from "../ui/treemap";
import { buildPathEventMap, ChangelogEvent, ChangelogEventType } from "../events";
import { detectSuspectedEvents } from "../suspect";
import { loadMonth, monthLabel, shiftMonth } from "../ui/loader";
import { buildDashboardSkeleton } from "../ui/skeleton";
import { ModalShell } from "../ui/modal-shell";
import { buildEmptyState } from "../ui/empty-state";
import { isMobile as isMobileView } from "../ui/responsive";
import { errorBanner } from "../ui/dom";
import { logError } from "../ui/error-log-panel";
import {
	buildDailyDigest,
	buildWeeklyDigest,
	computeContextualDefault,
	computeHotDocs,
	daysAgo,
	detectAbandonedDrafts,
	detectMassDeletions,
	forecastMonthText,
	samePeriodNet,
} from "../ui/smart";
import { swallow } from '../core/swallow'

// 异常删除提醒去重：同一会话内同文件同日只弹一次 Notice（模块级，跨渲染保持）
const notifiedDeletions = new Set<string>();

export const DASHBOARD_VIEW_TYPE = "vault-changelog-dashboard";

/** 看板渲染各子卡共享的依赖集合，避免 doRender 内变量层层透传。 */
interface DashDeps {
	store: ChangelogStore;
	state: ReturnType<ChangelogStore["getState"]>;
	data: Awaited<ReturnType<typeof loadMonth>>;
	month: string;
	src: ChangeSource | null;
	monthAll: FileChange[];
	events: ChangelogEvent[];
	pathEvents: Map<string, ChangelogEventType>;
}

/** renderInsightSection 的返回：各概览/洞察卡 + 需外溢给收件箱/B·的标量。 */
interface InsightResult {
	overviewCard: HTMLElement;
	profileCard: HTMLElement;
	streakCard: HTMLElement | null;
	digestCard: HTMLElement | null;
	weeklyCard: HTMLElement | null;
	insightCard: HTMLElement;
	trendData: import("../ui/change-trend").WeekTrendData;
	massDels: ReturnType<typeof detectMassDeletions>;
	netWordsTotal: number;
	pct: number;
	goalWord: number;
}

export class ChangelogDashboardView extends ItemView {
	plugin: VaultChangelog;
	private unsub: (() => void) | null = null;
	private expandedDays = new Set<string>();
	private trendMode: "count" | "words" = "count";
	private contribView: "year" | "month" = "year";
	// 情境化默认视图：本次打开落地时由时间/场景推算出的提示文案，手动导航后清除
	private contextualHint: string | undefined = undefined;
	// 单次渲染内的按月份 entries 缓存，避免 loadYearDays(12) 与 buildTrend(6) 重复打后端
	private monthCache = new Map<string, Promise<DayEntry[]>>();
	// 重复检测缓存（30s）：避免每次 render 全库扫盘；编辑触发的高频 render 命中缓存
	private dupCache: DuplicateCluster[] | null = null;
	private dupCacheAt = 0;
	/** 重复检测是否纳入「已删除笔记」的最后一个历史版本（幽灵项）。默认关，快照后端专属。 */
	private dupIncludeDeleted = false;
	/** 上一次幽灵项扫描的统计（用于卡片底部提示历史覆盖情况）。 */
	private dupStats: DuplicateDetectStats | null = null;
	// 年度增长趋势：选中年份、实时字数缓存、按年结果缓存（随库总量变化失效）
	private growthYear = new Date().getFullYear();
	private liveWordsCache: number | undefined = undefined;
	private growthCache = new Map<
		number,
		{ result: YearGrowthResult; liveFiles: number; liveWords: number }
	>();
	// Step3：自动疑似检测状态（undefined=尚未检测；数组=结果，可能为空）
	private suspected: ChangelogEvent[] | undefined = undefined;
	private detecting = false;
	// 指挥中心 redesign（A 本地命令栏 / B 收件箱 / C Live 打磨）扩展字段
	private cacheStats: { totalBytes: number; indexBytes: number; blobBytes: number; blobCount: number } | null = null;
	private lastRenderAt: Date | null = null;
	// 防闪烁：渲染序号（并发渲染只允许最新一次上屏）+ 缓存统计节流时间戳
	private renderSeq = 0;
	/** 首次渲染标记：首次 doRender 完成后置 true，用于跳过卡片入场动画避免闪烁 */
	private _renderedOnce = false;
	/** 键盘快捷键前缀状态：g 后等待 d/o/g 跳转分区 */
	private _zonePendingKey = "";
	private cacheStatsAt = 0;
	// 文件字数数据缓存（30s TTL）：doRender 与 renderRepoStats 共用，避免每次渲染全库重算字数分布
	private wordDataCache: { path: string; words: number }[] | null = null;
	private wordDataAt = 0;
	// 整理标记统计缓存（30s TTL）：本月变动笔记中「含划线 / 含删除线」的篇数，避免每次渲染重读文件
	private markupCache: { u: number; s: number } | null = null;
	private markupCacheAt = 0;
	// 冷热分区数据缓存（30s TTL）：全库 md 文件 × 后端全量索引，重算较重，渲染间复用
	/**
	 * 冷热分区：改成「共享 promise」而非「阻塞式结果」。
	 * 首屏只发起、不 await，卡片自己 await 同一条 promise —— 全库扫描不再卡住出图（2026-09-29 卡顿修复）。
	 */
	private hotColdPromise: Promise<import("../ui/hot-cold").HotColdResult | null> | null = null;
	private hotColdAt = 0;
	// 全月未过滤明细缓存：键 = 月份 + 刷新序号(refreshSignal)。同月、未触发刷新时复用，
	// 避免每次 render 重读全月变更（getFileChanges 会扫 blob）。refreshSignal 在数据写入/自愈时
	// 递增，自动失效，保证编辑后看到最新数据。
	private monthAllCache: { key: string; data: FileChange[] } | null = null;

	constructor(leaf: WorkspaceLeaf, plugin: VaultChangelog) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return DASHBOARD_VIEW_TYPE;
	}
	getDisplayText(): string {
		return "指挥中心";
	}
	getIcon(): string {
		return "grid-2x2";
	}

	async onOpen(): Promise<void> {
		this.closed = false;
		const store = this.plugin.store;
		// 情境化默认视图：在订阅前静默设置落地月份与聚焦维度，避免触发多余渲染
		if (this.plugin.settings.contextualDefault) {
		const now = new Date();
		const curMonth = monthKey(now);
		const ctx = computeContextualDefault(now, curMonth);
			if (ctx.month !== store.getState().selectedMonth) store.setMonth(ctx.month);
			store.setWeekFilter(ctx.weekFilter); // undefined 即取消本周聚焦
			this.contextualHint = ctx.hint;
		} else {
			this.contextualHint = undefined;
		}
		this.unsub = store.subscribe(() => this.scheduleRender());
		// 离开看板（切到其他标签页）时立刻作废在跑的渲染链；回来时若期间有脏数据再补渲染。
		// 只按 isShown 判断真正不可见，分栏里「可见但非 active」不取消，避免误伤。
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", () => {
				if (this.closed) return;
				if (!this.isVisible()) {
					if (this.isRendering) this.renderDirty = true;
					this.renderSeq++;
					return;
				}
				if (this.renderDirty) {
					this.renderDirty = false;
					this.scheduleRender(true);
				}
			}),
		);
		// 首屏渲染延后一帧：onOpen 里的 setMonth/setWeekFilter 会触发订阅回调，
		// 与这里的同步 render 在同一帧叠加成两次全量渲染，首开明显发涩（2026-09-29 卡顿修复）。
		window.setTimeout(() => {
			if (!this.closed) void this.render();
		}, 0);
		// 键盘快捷键跳转分区：g d 跳仓库仪表盘 · g o 跳变动监管与导出 · g g 回顶部
		this.contentEl.addEventListener("keydown", (ev: KeyboardEvent) => {
			const el = ev.target as HTMLElement;
			// 在输入框/可编辑区域时不拦截，避免影响筛选输入
			if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable))
				return;
			if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
			if (!ev.key) return;
			const key = ev.key.toLowerCase();
			if (this._zonePendingKey === "g") {
				this._zonePendingKey = "";
				if (key === "d") {
					this.contentEl.querySelector("#vc-zone-activity")?.scrollIntoView({ behavior: "smooth", block: "start" });
					ev.preventDefault();
				} else if (key === "o") {
					this.contentEl.querySelector("#vc-zone-repo")?.scrollIntoView({ behavior: "smooth", block: "start" });
					ev.preventDefault();
				} else if (key === "g") {
					this.contentEl.scrollTo({ top: 0, behavior: "smooth" });
					ev.preventDefault();
				}
				return;
			}
			if (key === "g") {
				this._zonePendingKey = "g";
				window.setTimeout(() => (this._zonePendingKey = ""), 800);
			}
		});
	}

	/** 切回可见（或布局变化）时，补一次因不可见被跳过的渲染。 */
	onResize(): void {
		this.scheduleRender();
	}
	/** Obsidian 的可见性判断：优先用 isShown（隐藏祖先也算不可见），否则回退 offsetParent。 */
	private isVisible(): boolean {
		const el = this.containerEl as HTMLElement & { isShown?: () => boolean };
		return typeof el.isShown === "function" ? el.isShown() : el.offsetParent !== null;
	}
	/** 渲染序号 + 关闭双重校验：过期渲染链不再取数、不再写 DOM。 */
	private isCurrent(seq: number): boolean {
		return !this.closed && seq === this.renderSeq;
	}
	async onClose(): Promise<void> {
		this.closed = true;
		this.renderSeq++;
		this.unsub?.();
		this.unsub = null;
		if (this.renderTimer !== null) {
			clearTimeout(this.renderTimer);
			this.renderTimer = null;
		}
		// 关闭即释放全库级缓存：下次打开必须重扫，避免长期挂着旧结果/占内存。
		this.hotColdPromise = null;
		this.hotColdAt = 0;
		this.monthAllCache = null;
		this.wordDataCache = null;
		this.wordDataAt = 0;
		this.dupCache = null;
		this.dupCacheAt = 0;
		this.cacheStats = null;
		this.cacheStatsAt = 0;
		this.staleCacheBy.clear();
		this.lineageEdgesCache = null;
		this.lineageEdgesAt = 0;
		this.contentEl.empty();
	}

	private get src(): ChangeSource | null {
		return this.plugin.changeSource;
	}

	/** 年度增长趋势卡：每月末累计文件数（堆叠柱）+ 累计总字数（折线），点击某月下钻按日明细。 */
	private async buildYearGrowthCard(src: ChangeSource | null): Promise<HTMLElement> {
		if (!src) {
			return buildCard({
				icon: "bar-chart-3",
				title: "年度增长趋势",
				content: buildEmptyState({ icon: "alert-triangle", text: "后端不可用" }),
			});
		}
		const liveFiles = this.app.vault.getFiles().length;
		if (this.liveWordsCache === undefined) {
			this.liveWordsCache = await computeLiveWords(this.app);
		}
		const cached = this.growthCache.get(this.growthYear);
		let result: YearGrowthResult;
		if (cached && cached.liveFiles === liveFiles && cached.liveWords === this.liveWordsCache) {
			result = cached.result;
		} else {
			result = await computeYearGrowth(
				this.growthYear,
				src,
				liveFiles,
				this.liveWordsCache,
			);
			this.growthCache.set(this.growthYear, {
				result,
				liveFiles,
				liveWords: this.liveWordsCache,
			});
		}

		const chartWrap = document.createElement("div");
		const detail = document.createElement("div");
		detail.className = "vc-yeargrowth-detail-slot";
		const draw = (r: YearGrowthResult) =>
			buildYearGrowthChart(r, (mo) => void this.toggleGrowthDetail(result, mo, detail));
		chartWrap.appendChild(draw(result));
		if (!result.hasAnyData) {
			chartWrap.appendChild(buildEmptyState({ icon: "calendar-x", text: "本年暂无记录", sub: "今年还没有捕获到笔记变动；编辑笔记后自动出现。" }));
		}
		chartWrap.appendChild(detail);

		const prev = document.createElement("button");
		prev.className = "vc-card-action-btn";
		prev.textContent = "‹ " + (this.growthYear - 1);
		prev.addEventListener("click", () => {
			this.growthYear--;
			this.render();
		});
		const next = document.createElement("button");
		next.className = "vc-card-action-btn";
		next.textContent = this.growthYear + 1 + " ›";
		next.addEventListener("click", () => {
			this.growthYear++;
			this.render();
		});

		return buildCard({
			icon: "bar-chart-3",
			title: "年度增长趋势",
			content: chartWrap,
			actions: [prev, next],
		});
	}

	private async toggleGrowthDetail(
		result: YearGrowthResult,
		mo: string,
		slot: HTMLElement,
	): Promise<void> {
		if (slot.dataset.mo === mo) {
			slot.empty();
			delete slot.dataset.mo;
			return;
		}
		slot.dataset.mo = mo;
		slot.empty();
		slot.appendChild(buildYearGrowthDetail(result, mo));
	}

	// ===== 三.F 正向聚合：按文件夹 / 标签筛选 =====

	private parseList(s: string): string[] {
		return (s || "")
			.split(/[,，\s]+/)
			.map((x) => x.trim().replace(/^#/, ""))
			.filter(Boolean);
	}

	/** 按文件夹前缀 + 标签过滤变动（任一文件夹命中且任一标签命中才保留）。 */
	private filterChanges(
		changes: FileChange[],
		folders: string[],
		tags: string[],
	): FileChange[] {
		const cache = this.app.metadataCache;
		return changes.filter((c) => {
			if (folders.length) {
				const ok = folders.some((f) =>
					c.path === f || c.path.startsWith(f.endsWith("/") ? f : f + "/"),
				);
				if (!ok) return false;
			}
			if (tags.length) {
				const file = this.app.vault.getAbstractFileByPath(c.path);
				let fileTags: string[] = [];
				if (file instanceof TFile) {
					const mc = cache.getFileCache(file);
					const raw = mc?.frontmatter?.tags;
					if (Array.isArray(raw)) fileTags = raw.map(String);
					else if (typeof raw === "string")
						fileTags = raw.split(/\s+/).filter(Boolean);
				}
				const norm = fileTags.map((t) => t.replace(/^#/, "").toLowerCase());
				if (!tags.some((t) => norm.includes(t.toLowerCase()))) return false;
			}
			return true;
		});
	}

	/** 由变动明细重建按日聚合（供热力图 / 趋势 / 日报表在筛选后保持一致）。 */
	private entriesFromChanges(changes: FileChange[]): DayEntry[] {
		const map = new Map<string, DayEntry>();
		for (const c of changes) {
			const day = c.timestamp.slice(0, 10);
			let e = map.get(day);
			if (!e) {
				e = { date: day, totalChanges: 0, added: 0, modified: 0, deleted: 0, renamed: 0 };
				map.set(day, e);
			}
			e.totalChanges++;
			if (c.status === "added") e.added++;
			else if (c.status === "modified") e.modified++;
			else if (c.status === "deleted") e.deleted++;
		}
		return [...map.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
	}

	/** 当月最活跃星期：按单日 totalChanges 最高者取星期名（用于本月小结）。 */
	private topActiveWeekday(entries: { date: string; totalChanges: number }[]): string {
		let bi = -1;
		let bc = -1;
		const names = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
		for (const e of entries) {
			if (e.totalChanges > 0) {
				const d = new Date(e.date + "T00:00:00").getDay();
				if (e.totalChanges > bc) {
					bc = e.totalChanges;
					bi = d;
				}
			}
		}
		return bi >= 0 ? names[bi] : "";
	}

	/**
	 * D1 整理标记统计卡：本月变动笔记中「含划线 / 含删除线」的篇数。
	 * 复用现有变动明细（monthAll）逐篇 cachedRead 后跑提取；30s TTL 缓存避免每次渲染重读。
	 * 口径：只看仍存在的 Markdown 文件（已删除 / 重命名路径跳过），与状态分布等模块一致。
	 */
	private async buildMarkupCard(monthAll: FileChange[]): Promise<HTMLElement> {
		if (monthAll.length === 0) {
			return buildCard({
				icon: "pen-line",
				title: "整理标记统计（本月变动笔记）",
				content: buildEmptyState({
					icon: "minus",
					text: "本月无变动笔记",
					sub: "记录一次本地快照后，这里会按篇统计「含划线 / 含删除线」。",
					action: {
						label: "记录一次版本",
						primary: false,
						onClick: () => {
							void this.plugin.recordCheckpoint().then(() => this.plugin.store.refresh());
						},
					},
				}),
			});
		}
		const now = Date.now();
		if (!this.markupCache || now - this.markupCacheAt > 30_000) {
			let uNotes = 0;
			let sNotes = 0;
			const seen = new Set<string>();
			for (const c of monthAll) {
				if (seen.has(c.path)) continue;
				seen.add(c.path);
				const f = this.app.vault.getAbstractFileByPath(c.path);
				if (!(f instanceof TFile)) continue;
				try {
					const content = await this.app.vault.cachedRead(f);
					if (extractUnderlines(content).length > 0) uNotes++;
					if (extractStrikethroughs(content).length > 0) sNotes++;
				} catch (e) {
				  /* 跳过读不到的文件 */
				  swallow('views/changelog-dashboard-view:silent', e)
				}
			}
			this.markupCache = { u: uNotes, s: sNotes };
			this.markupCacheAt = now;
		}
		const m = this.markupCache;
		const body = document.createElement("div");
		body.className = "vc-markup-stats";
		const row1 = body.createDiv({ cls: "vc-markup-stat" });
		row1.createSpan({ cls: "vc-markup-num", text: String(m.u) });
		row1.createSpan({ cls: "vc-markup-label", text: "篇含划线（已整理）" });
		const row2 = body.createDiv({ cls: "vc-markup-stat" });
		row2.createSpan({ cls: "vc-markup-num", text: String(m.s) });
		row2.createSpan({ cls: "vc-markup-label", text: "篇含删除线（待定删）" });
		return buildCard({
			icon: "pen-line",
			title: "整理标记统计（本月变动笔记）",
			content: body,
		});
	}

	private buildFilterCard(): HTMLElement {
		const wrap = document.createElement("div");
		const row1 = wrap.createDiv({ cls: "vc-export-form-row" });
		row1.createSpan({ text: "文件夹" });
		const fInput = row1.createEl("input", {
			type: "text",
			value: this.plugin.settings.includeFolders ?? "",
		});
		fInput.placeholder = "逗号分隔，如 项目A,日记";
		fInput.addEventListener("change", async () => {
			this.plugin.settings.includeFolders = fInput.value.trim();
			await this.plugin.saveSettings();
			this.render();
		});
		const row2 = wrap.createDiv({ cls: "vc-export-form-row" });
		row2.createSpan({ text: "标签" });
		const tInput = row2.createEl("input", {
			type: "text",
			value: this.plugin.settings.includeTags ?? "",
		});
		tInput.placeholder = "逗号分隔，如 #project,#diary";
		tInput.addEventListener("change", async () => {
			this.plugin.settings.includeTags = tInput.value.trim();
			await this.plugin.saveSettings();
			this.render();
		});
		return buildCard({ icon: "search", title: "按文件夹 / 标签筛选", content: wrap });
	}

	private isRendering = false;
	/** 「今天」卡异步填充的序号：每次重绘 +1，旧填充回来时若序号已变则丢弃（防写回已卸载 DOM / 旧数据）。 */
	private todaySeq = 0;
	private renderTimer: number | null = null;
	private renderDirty = false; // 渲染期间发生数据变更时置脏，待本次渲染完整跑完后再合并渲染一次
	private closed = false;
	private activityCollapsed = false; // 上分区「仓库变动看板」是否折叠（默认展开）
	private repoCollapsed = true; // 下分区「仓库笔记仪表盘」是否折叠（默认折叠，藏起 O(全库) 重灾区）
	// 分节折叠态：原来只挂在 DOM class 上，每次整页重建都会全部展开。
	// 按节标题存实例级 Map，重建时读回（与 zone 级 activityCollapsed/repoCollapsed 同策略）。
	private sectionCollapsed = new Map<string, boolean>();
	// 顶栏「待处理 N」徽标：顶栏在 doRender 早期同步构建，收件箱在后面异步算完，
	// 所以先放占位、buildInbox 拿到条目数后再回填（与分帧渲染同策略）。
	private inboxBadgeEl: HTMLSpanElement | null = null;
	private activitySummaryText = ""; // 折叠态纯文字摘要（展开后回填缓存）
	private repoSummaryText = "";
	// 陈旧笔记扫描（全库 mtime 遍历）+ 重构链路边（全库 frontmatter 扫描）均较重，
	// 用 30s TTL 缓存，避免编辑触发的高频渲染每次都重算这两项 O(全库) 热点。
	/**
	 * 陈旧扫描缓存：按阈值分桶 + 30s TTL。
	 * 血案（2026-09-29）：首屏一帧内 getStaleNotes 被调 3 次（沉睡文档 / 陈旧提醒 / 陈旧卡），
	 * git 后端每次都要逐文件 stat 全库 → 三倍磁盘 IO，是看板卡顿主因之一。
	 * 现在同阈值只扫一次，跨调用点共享（见 getStaleCached）。
	 */
	private staleCacheBy = new Map<number, { res: StaleResult; at: number }>();
	private lineageEdgesCache: ReturnType<typeof buildLineageEdges> | null = null;
	private lineageEdgesAt = 0;
	// 上次渲染时 store 的状态指纹：同月且 refreshSignal 未变即视为数据无变化，跳过全量重建。
	// 避免 Obsidian 后台缓存活动被放大成高频 doRender（放置不动也卡）。
	private lastRenderFp = "";
	/**
	 * 渲染指纹：必须涵盖**所有**影响渲染的 store 字段。
	 * 只盯 refreshSignal 会让 month / day / week / status / sinceOpen 的变更被误判为
	 * 「数据无变化」而整页不重渲（表现为点了没反应，见面板/浏览器的同款修复）。
	 * sinceOpen 会影响 buildFilterCapsule 是否显示「自打开以来」胶囊。
	 */
	private stateFp(): string {
		const s = this.plugin.store.getState();
		return `${s.selectedMonth}|${s.refreshSignal}|${s.dayFilter ?? ""}|${s.weekFilter ?? ""}|${s.statusFilter?.join(",") ?? ""}|${s.sinceOpen ?? ""}`;
	}
	private scheduleRender(force = false): void {
		// 视图不可见（切到别的标签页 / 侧栏收起）时跳过渲染，仅置脏，待可见再补
		if (!this.isVisible()) {
			this.renderDirty = true;
			return;
		}
		// 防抖：编辑高频触发 store 订阅回调时，合并为一次渲染，避免整页反复全量重算导致卡顿/死机。
		// 渲染进行中（isRendering）的调用仍走即时路径，保证当前帧不丢失。
		const fp = this.stateFp();
		if (!force && fp === this.lastRenderFp) return; // 数据无变化，跳过全量重建
		if (this.isRendering) {
			// 正在渲染：不立即重入（否则新 render 会让 renderSeq 变化，导致当前分帧渲染
			// 中途 rafAppend 校验失败、断点之后的卡片永远 append 不上 → 底部空白/加载不出来）。
			// 改为置脏标志，待本次渲染完整上屏后再合并一次，既修复底部空白又避免死循环重渲染。
			this.renderDirty = true;
			return;
		}
		// 防抖：编辑期间连续高频触发时，重置计时器，仅「停手」指定时长后才重建一次，
		// 避免每次按键都整树重算导致卡顿（配合分区折叠，聚焦区外的 O(全库) 计算亦被跳过）。
		if (this.renderTimer !== null) {
			clearTimeout(this.renderTimer);
		}
		this.renderTimer = window.setTimeout(() => {
			this.renderTimer = null;
			void this.render();
		}, 1500);
	}
	private async render(): Promise<void> {
		// 注入新增模块（变动幅度分布卡片等）所需的运行时样式
		injectVcFeatureStyles();
		// 重入熔断：防止 store 订阅回调在渲染进行中再次同步触发 render 导致递归死循环
		if (this.closed) return; // 视图已关闭，放弃渲染，避免写入已卸载 DOM
		if (!this.isVisible()) {
			this.renderDirty = true; // 不可见时连骨架屏都不铺，彻底不启动全库取数
			return;
		}
		if (this.isRendering) return;
		this.isRendering = true;
		// 滚动位置保持：doRender 会 empty()+分帧 append 整页，滚动条会被打回顶部。
		// 注意实际滚动发生在 this.contentEl（见 styles.css 的 .vc-dashboard 注释），不是 .vc-dashboard。
		const keepScrollTop = this.contentEl.scrollTop;
		try {
			await this.doRender();
			// 渲染完成：记录本次 store 状态指纹，供 scheduleRender 判断「数据无变化则跳过」。
			// BUG-03：若 doRender 期间数据变了（renderDirty），此时 stateFp() 已是新值，
			// 无条件写入会让 finally 的补渲染因指纹相等被跳过 → 变更永不上屏。
			// 有脏标志时不写，让下一轮必然执行。
			if (!this.renderDirty) this.lastRenderFp = this.stateFp();
			// 等一帧让分帧 append 后的布局稳定再恢复，否则内容高度不足时设置会被浏览器 clamp 掉。
			requestAnimationFrame(() => {
				if (!this.closed) this.contentEl.scrollTop = keepScrollTop;
			});
		} catch (e) {
		logError("[仓库仪表盘] 看板渲染失败", e instanceof Error ? e.message : String(e));
		this.contentEl.empty();
		const msg = e instanceof Error ? e.message : String(e);
		const err = errorBanner(this.contentEl, {
			message: "看板渲染出错：" + msg,
			stack: e instanceof Error ? e.stack : undefined,
			retry: () => this.render(),
		});
		// 一键复制完整错误信息（含堆栈），方便用户直接粘贴给开发者
		const copyBtn = err.createEl("button", {
			text: "复制错误信息",
			cls: "vc-tool-btn",
		});
		const fullText = "看板渲染出错：" + msg + (e instanceof Error && e.stack ? "\n\n" + e.stack : "");
		copyBtn.addEventListener("click", async () => {
			try {
				await navigator.clipboard.writeText(fullText);
				copyBtn.textContent = "已复制";
				setTimeout(() => (copyBtn.textContent = "复制错误信息"), 1500);
			} catch {
				// clipboard API 不可用时回退到 execCommand
				const ta = document.createElement("textarea");
				ta.value = fullText;
				document.body.appendChild(ta);
				ta.select();
				document.execCommand("copy");
				document.body.removeChild(ta);
				copyBtn.textContent = "已复制";
				setTimeout(() => (copyBtn.textContent = "复制错误信息"), 1500);
			}
		});
		} finally {
			this.isRendering = false;
			// 渲染期间若有数据变更（脏标志），等「停手 1.5s」后再合并跑一轮，
			// 而非立即再 render —— 否则持续写作（每 <1.5s 一次保存）时，一次完整渲染
			// 期间又来刷新→置脏→渲染完立刻又渲染，形成无间隔的渲染链，主线程被持续占满 → 看板越用越卡。
			// 复用 scheduleRender 的防抖后，连锁渲染也要等安静窗口，断开紧循环；
			// renderSeq 保证不会并发写 DOM、单次渲染必完整（无底部空白），数据最终仍会更新。
			if (this.renderDirty) {
				this.renderDirty = false;
				void this.scheduleRender();
			}
		}
	}

	/** 自动疑似检测：扫描 vault 近期相似文档，结果存于 this.suspected；绝不自动落标记。 */
	private async runDetection(): Promise<void> {
		if (this.detecting) return;
		this.detecting = true;
		this.render();
		try {
			const existing = await this.plugin.events.load();
			const result = await detectSuspectedEvents(this.app, existing, { silent: true });
			this.suspected = result;
		} catch (e) {
			logError("[仓库仪表盘] 自动疑似检测失败", e instanceof Error ? e.message : String(e));
			this.suspected = [];
		} finally {
			this.detecting = false;
			this.render();
		}
	}

	/** 每个会话仅首次打开看板时自动检测一次（之后由「重新检测」按钮手动触发）。 */
	private ensureSuspected(): void {
		if (
			this.suspected === undefined &&
			!this.detecting &&
			this.plugin.settings.autoSuspectDetect
		) {
			void this.runDetection();
		}
	}

	/** 让出一帧（5.1 分帧增量渲染：把长任务拆到多帧，避免卡死主线程）。 */
	private raf(): Promise<void> {
		return new Promise((resolve) => requestAnimationFrame(() => resolve()));
	}

	/** 生成「点按后才统计」的重卡：首屏只放占位，避免全库 stat / O(n²) 比对抢主线程。 */
	private lazyHeavyCard(
		seq: number,
		icon: string,
		title: string,
		loader: () => Promise<HTMLElement>,
		hint = "点按后再统计，避免首屏全库扫描",
	): HTMLElement {
		const body = buildEmptyState({ icon: "loader", text: hint });
		const btn = document.createElement("button");
		btn.className = "vc-tool-btn";
		btn.textContent = "展开统计";
		const card = buildCard({ icon, title, content: body, actions: [btn] });
		let started = false;
		btn.addEventListener("click", async () => {
			if (started) return;
			started = true;
			btn.disabled = true;
			btn.textContent = "统计中…";
			body.empty();
			body.createDiv({ cls: "vc-muted", text: "正在统计…" });
			try {
				const real = await loader();
				if (!this.isCurrent(seq)) return;
				card.replaceWith(real);
			} catch {
				if (!this.isCurrent(seq)) return;
				body.empty();
				body.createDiv({ cls: "vc-muted", text: "统计失败，请重试。" });
				started = false;
				btn.disabled = false;
				btn.textContent = "重试";
			}
		});
		return card;
	}

	/** 冷热分区数据按需发起（30s TTL），不再在首屏直接创建 promise。 */
	private ensureHotCold(
		src: ChangeSource | null,
		monthAll: FileChange[],
	): Promise<import("../ui/hot-cold").HotColdResult | null> {
		if (!this.hotColdPromise || Date.now() - this.hotColdAt > 30_000) {
			this.hotColdAt = Date.now();
			this.hotColdPromise = gatherHotColdData(this.app, src, monthAll).catch(() => null);
		}
		return this.hotColdPromise;
	}

	/** 5.1：带渲染序号校验地把一个区块上屏；过期渲染（已有更新的 render 启动）直接丢弃，避免并发写 DOM 错乱。 */
	private async rafAppend(seq: number, target: HTMLElement, el: HTMLElement): Promise<boolean> {
		if (!this.isCurrent(seq)) return false;
		await this.raf();
		if (!this.isCurrent(seq)) return false;
		target.appendChild(el);
		return true;
	}

	/** 5.1：同上，但用 insertBefore（命令栏 / 收件箱插到分区顶部）。 */
	private async rafInsertBefore(
		seq: number,
		target: HTMLElement,
		el: HTMLElement,
		ref: ChildNode | null,
	): Promise<boolean> {
		if (!this.isCurrent(seq)) return false;
		await this.raf();
		if (!this.isCurrent(seq)) return false;
		target.insertBefore(el, ref);
		return true;
	}

	private async doRender(): Promise<void> {
		const store: ChangelogStore = this.plugin.store;
		const state = store.getState();
		// 防闪烁：双缓冲渲染 —— 旧内容保持在屏，先离屏建好整棵新 DOM，
		// 全部数据就绪后一次性替换；渲染序号保证并发渲染只有最新一次上屏。
		// 序号必须在第一次 await 之前分配，离开视图时 ++renderSeq 才能取消后续所有取数。
		const seq = ++this.renderSeq;
		// 骨架屏：异步取数(loadMonth/缓存统计/明细)期间先铺占位卡片，消除白屏与卡顿感。
		// 仅当内容区为空时插入（首次渲染/被 render() 清空后），数据就绪后由下方整棵 root 顶替。
		if (!this.contentEl.firstChild) {
			this.contentEl.appendChild(buildDashboardSkeleton());
		}
		let data = await loadMonth(this.src, state);
		if (!this.isCurrent(seq)) return;
		const month = state.selectedMonth;
		const src = this.src;
		const prevScroll = this.contentEl.scrollTop;
		// 注意：不再 this.monthCache.clear() —— monthCache 以「月份」为 key 天然跨渲染复用，
		// 贡献日历(loadYearDays×12) 与 趋势卡(buildTrend×6) 命中缓存后避免每次渲染重读全年后端，
		// 这是看板「加载慢/死机」的主要热点之一。仅在切换年份时需要刷新，由 loadYearDays 自行管理。
		// 缓存统计较重（stat 全部 blob）：30s 内复用上次结果，避免编辑触发的高频渲染反复扫盘
		if (!this.cacheStats || Date.now() - this.cacheStatsAt > 30_000) {
			try {
				this.cacheStats = await this.plugin.getCacheStats();
			} catch {
				this.cacheStats = null;
			}
			this.cacheStatsAt = Date.now();
		}
		if (!this.isCurrent(seq)) return;
		// 全月未过滤明细：供状态分布/最活跃文件/周活跃分布/写作画像使用
		// （与「概览统计」的已过滤口径区分，避免筛选后这些模块变成单色/异常）
		// 同月 + 未刷新时复用缓存，避免每次 render 重读全月变更（getFileChanges 扫 blob）。
		const monthAllKey = `${month}|${state.refreshSignal}`;
		let monthAll: FileChange[];
		if (this.monthAllCache && this.monthAllCache.key === monthAllKey) {
			monthAll = this.monthAllCache.data;
		} else {
			monthAll = this.src ? await this.src.getFileChanges({ month }) : [];
			this.monthAllCache = { key: monthAllKey, data: monthAll };
		}
		if (!this.isCurrent(seq)) return;

		// 合并 / 拆分 / 重组 事件（手动标记 + 后续自动疑似），用于徽章与重组卡
		const events: ChangelogEvent[] = await this.plugin.events.load();
		if (!this.isCurrent(seq)) return;
		const pathEvents = buildPathEventMap(events);

		// 三.F 正向聚合：按文件夹 / 标签只看指定范围的变动（纯本地筛选，与真正的 git 无关）
		const folders = this.parseList(this.plugin.settings.includeFolders);
		const tags = this.parseList(this.plugin.settings.includeTags);
		if (folders.length || tags.length) {
			monthAll = this.filterChanges(monthAll, folders, tags);
			const fc = this.filterChanges(data.changes, folders, tags);
			data = { ...data, changes: fc, entries: this.entriesFromChanges(fc) };
		}
		// 离屏根节点：构建期间不挂到 contentEl，避免用户看到半成品/空白帧
		const root = document.createElement("div");
		root.className = "vc-dashboard";

		// 抽取后的各子卡共享依赖，避免变量层层透传
		const d: DashDeps = { store, state, data, month, src, monthAll, events, pathEvents };

		// 冷热分区数据（全库累计口径，30s TTL）已改为点按卡片才通过 ensureHotCold 发起，首屏不再创建 promise。
		// curMonth 提前到 doRender 作用域，供顶栏卡 / 洞察卡共用
		const curMonth = monthKey(new Date());
		// 今日日期串（供 B·收件箱本地语义使用，原由顶栏卡内联、提取后上提到此处）
		const todayISO = dateKey(new Date());

		// 仓库级摘要：一句话回答「这段时间仓库发生了什么 / 该关注什么」。
		// 直接复用 monthAll（其缓存键含月份 + refreshSignal），不新增 IO，也不受正向筛选影响。
		const digest = buildRepoDigest({ changes: monthAll, month, todayISO });
		const digestBody = document.createElement("div");
		digestBody.className = "vc-repo-digest";
		digestBody.createSpan({ cls: "vc-repo-digest-text", text: digest.text });
		// VC-R4：卡上复制按钮，点击复制当前口径摘要；与命令面板命令共用同一份文本。
		const digestCopy = digestBody.createEl("button", { cls: "vc-repo-digest-copy", text: "复制摘要" });
		digestCopy.title = "复制当前仓库脉搏摘要到剪贴板（命令面板：复制仓库脉搏摘要）";
		digestCopy.addEventListener("click", () => void copyTextToClipboard(digest.text).then((ok) => {
			new Notice(ok ? "仓库脉搏摘要已复制" : "复制失败，请检查剪贴板权限", 4000);
		}));
		const digestCard = buildCard({ icon: "compass", title: "仓库脉搏", content: digestBody });

		// 情境化默认视图：本次打开落地的情境提示（手动导航后清除）
		if (this.contextualHint) {
			const hintBar = root.createDiv({ cls: "vc-context-hint" });
			hintBar.createSpan({ cls: "vc-context-hint-text", text: this.contextualHint });
			const closeBtn = hintBar.createEl("button", {
				cls: "vc-context-hint-close",
				text: "×",
			});
			closeBtn.addEventListener("click", () => {
				this.contextualHint = undefined;
				this.render();
			});
		}

		// ① 顶栏卡片：月份切换 + 回到本月（非当月时）+ 后端徽章 + 待提交 + 刷新
		const topCard = this.renderTopCard(store, month, curMonth, src, data);
		root.appendChild(topCard);

		// ①b 「今天」总入口（2026-11-18）：先同步占位，再异步填充（取数要读全库正文/联动）。
		// 序号守卫：重绘后旧的异步结果到达时序号已变 → 丢弃，避免写回被 empty() 卸载的 DOM。
		const todaySlot = document.createElement("div");
		todaySlot.className = "vc-today-slot";
		todaySlot.createSpan({ cls: "vc-today-slot-loading", text: "正在汇总今天要紧的事…" });
		root.appendChild(todaySlot);
		const mySeq = ++this.todaySeq;
		void buildTodayPanel(this.plugin as never, {
			onOpenReport: () => {
				new DayChangesModal(this.app, this.plugin, this.plugin.dayKey(new Date())).open();
			},
			onOpenView: (type) => void this.plugin.activateView(type).catch(() => {}),
		}).then((panel) => {
			if (this.closed || mySeq !== this.todaySeq || !todaySlot.isConnected) return;
			todaySlot.empty();
			todaySlot.appendChild(panel);
		});

		// 两分区（上下排布，均可完全折叠为纯文字摘要条）：
		// 上=仓库笔记仪表盘（默认折叠，藏起 O(全库) 重灾区，仅一行摘要）；下=仓库变动看板（默认展开）。
		// 折叠态只渲染一条纯文字摘要、跳过该区所有卡片构建（不重算 O(全库)），聚焦另一区。
		const buildZone = (title: string, kind: "activity" | "repo", collapsed: boolean, summary: string): { el: HTMLElement; body: HTMLElement } => {
			const el = root.createDiv({ cls: `vc-dash-zone vc-dash-zone-${kind}${collapsed ? " is-collapsed" : ""}` });
			el.id = kind === "activity" ? "vc-zone-activity" : "vc-zone-repo";
			const head = el.createDiv({ cls: "vc-dash-zone-head" });
			const arrow = head.createSpan({ cls: "vc-zone-fold", text: collapsed ? "▸" : "▾" });
			arrow.title = "折叠 / 展开（聚焦另一区，折叠区不重算）";
			head.createSpan({ cls: "vc-zone-title", text: title });
			const sum = head.createSpan({ cls: "vc-zone-summary", text: summary || "" });
			const body = el.createDiv({ cls: "vc-dash-zone-body" });
			if (collapsed) body.style.display = "none";
			head.addEventListener("click", () => {
				if (kind === "activity") this.activityCollapsed = !this.activityCollapsed;
				else this.repoCollapsed = !this.repoCollapsed;
				this.render();
			});
			return { el, body };
		};
		const repoZone = buildZone("仓库笔记仪表盘", "repo", this.repoCollapsed, this.repoSummaryText);
		const activityZone = buildZone("仓库变动看板", "activity", this.activityCollapsed, this.activitySummaryText);
		// 兼容别名：原变动区 / 操作区卡片仍 append 到「仓库变动看板」区，无需逐处改动。
		const zoneDash = activityZone.body;
		const zoneOps = activityZone.body;

		// 5.1 分帧增量渲染：先把「顶栏 + 空分区」上屏，用户立即看到结构；
		// 其余区块在下方 rAF 分批 append，避免 20+ 卡片一次性同步构建卡死主线程。
		if (seq !== this.renderSeq) return;
		this.contentEl.empty();
		this.contentEl.appendChild(root);


		// 选中状态提示：点击清除（与右侧栏一致）
		const capsule = buildFilterCapsule(state, () => store.clearFilters());
		if (capsule) {
			root.appendChild(capsule);
			const hint = root.createEl("div", {
				cls: "vc-filter-hint vc-clickable",
				text: "已选中筛选条件 · 点击此处取消选中",
			});
			hint.addEventListener("click", () => store.clearFilters());
		}

		// 三.F 正向聚合筛选卡片（按文件夹 / 标签只看指定范围）
		root.appendChild(this.buildFilterCard());

		// 卡片统一竖向排列（不再横向分栏）

		// 概览 / 画像 / 打卡 / 小结 / 今日聚焦 / 本周回顾 等聚合卡统一抽取到 renderInsightSection
		const ins = await this.renderInsightSection(d, curMonth, seq);
		if (!this.isCurrent(seq)) return;

		// ②-d 洞察模块群：与「时间×数量」类图表领域不同的卡片（陈旧/活跃文件夹/高产日榜）
		const staleCard = await this.buildStaleCard();
		if (!this.isCurrent(seq)) return;
		const dupCard = this.lazyHeavyCard(
			seq,
			"copy",
			"重复文件",
			() => this.buildDuplicateCard(),
			"点按后再扫描重复文件（O(n²) 全库比对）",
		);
		const folderCard = this.buildFolderActivityCard(data.changes);
		const topDaysCard = this.buildTopDaysCard(data.changes);

		// ③ 贡献日历卡（2.0 升级：GitHub 式年度贡献图，支持 年/月 切换）
		const yearDays = await this.loadYearDays(month);
		if (!this.isCurrent(seq)) return;
		const heatCard = this.renderContribCard(d, yearDays);

		// ④ 趋势双折线卡（核心新增）
		const trendCard = this.renderTrendCard(d, ins.goalWord);

		// ⑤ 日报表卡（记账台账式：日期 / 增加 / 减少 / 结余，各列含文件数 + 字数；可点行下钻 dayFilter）
		const dailyCard = this.renderDailyCard(d);

		// ⑥ 状态分布卡（新增文件模块）：新增/修改/删除 占比，点击可下钻筛选
		const statusBody = buildStatusDist(monthAll, (s) => store.setStatusFilter([s]));
		const statusCard = buildCard({ icon: "puzzle", title: "状态分布", content: statusBody });

		// ⑦ 最活跃文件 Top 10 卡（新增文件模块）：本月变更次数最多的文件
		const topBody = buildTopFiles(
			monthAll,
			(p) => this.openPath(p),
			10,
			pathEvents,
			(p) => {
				if (this.src) {
					new FileHistoryModal(this.app, this.src, p, this.plugin.store).open();
				}
			},
		);
		const topFilesCard = buildCard({ icon: "trophy", title: "最活跃文件 Top 10", content: topBody });

		// ⑧ 周活跃分布卡（新增文件模块）：按星期统计变更频次
		const weekBody = buildWeekdayDist(monthAll);
		const weekCard = buildCard({ icon: "calendar-days", title: "周活跃分布", content: weekBody });

		// ⑧-b 变动幅度分布卡：本月变更按「净字数幅度」分 4 段（±300 字阈值），按文件数统计，移动端友好的文字+数字卡片
		const magBody = this.buildMagnitudeDist(monthAll);
		const magCard = buildCard({ icon: "activity", title: "变动幅度分布（±300 字）", content: magBody });

		// ⑧-c 变动文件冷热分区卡：改为点按后才跑全库变动频次扫描
		const hcCard = this.lazyHeavyCard(
			seq,
			"thermometer",
			"变动文件冷热分区",
			async () => {
				const hc = await this.ensureHotCold(src, monthAll);
				if (!hc) {
					return buildCard({
						icon: "thermometer",
						title: "变动文件冷热分区",
						content: buildEmptyState({ icon: "info", text: "暂无冷热分区数据" }),
					});
				}
				const hcBody = buildHotColdCard({
					result: hc,
					onOpenBucket: (key) => {
						const fs = filesInBucket(hc, key);
						const label = CHANGE_BUCKETS.find((b) => b.key === key)?.label ?? "";
						new HotColdFileModal(this.app, `变动频次 · ${label}（${fs.length}）`, fs, (f) => this.archiveColdFile(f)).open();
					},
					onOpenCold: () => {
						const fs = hc.files.filter((f) => f.changeCount === 0);
						new HotColdFileModal(this.app, `冷文件 · 从未变动（${fs.length}）`, fs, (f) => this.archiveColdFile(f)).open();
					},
					onOpenHot: () => {
						const fs = hc.files.filter((f) => f.changeCount > 0);
						new HotColdFileModal(this.app, `热文件 · 累计变动（${fs.length}）`, fs, (f) => this.archiveColdFile(f)).open();
					},
				});
				return buildCard({ icon: "thermometer", title: "变动文件冷热分区", content: hcBody, cls: "vc-card-noclip" });
			},
			"点按后再扫描全库变动频次",
		);

		// ⑧-d 变动文件趋势图卡：本周 vs 上周双折线对比，点击下钻对比 + 本周变动文件
		let weekTrendCard: HTMLElement | null = null;
		if (ins.trendData) {
			const trendBody = buildTrendCard(ins.trendData, () => {
				new WeeklyTrendModal(this.app, ins.trendData!).open();
			});
			weekTrendCard = buildCard({ icon: "trending-up", title: "变动文件趋势 · 本周 vs 上周", content: trendBody, cls: "vc-card-noclip" });
		}

		// 底部整宽：近半年趋势 + 导出中心 + 发布流
		const sixCard = await this.renderSixCard(month);
		if (!this.isCurrent(seq)) return;

		const exportCard = this.buildExportEntryCard();

		const publishCard = await this.renderPublishCard(src, store);
		if (!this.isCurrent(seq)) return;

		// 按语义分节（竖向排列 + 节标题），统一观感与阅读动线
		// collapsible=true 时点击标题栏可折叠/展开正文
		const section = (
			title: string,
			cards: (HTMLElement | null)[],
			opts?: { collapsible?: boolean; sticky?: boolean },
		): HTMLElement => {
			const sec = document.createElement("div");
			sec.className = "vc-section";
			const body = document.createElement("div");
			body.className = "vc-section-body";
			const t = sec.createDiv({ cls: "vc-section-title" });
			if (opts?.sticky) t.classList.add("is-sticky");
			if (opts?.collapsible) {
				const remembered = this.sectionCollapsed.get(title) ?? false;
				if (remembered) sec.classList.add("is-collapsed");
				const fold = t.createSpan({ cls: "vc-section-fold", text: remembered ? "▸" : "▾" });
				fold.setAttribute("aria-hidden", "true");
				t.addEventListener("click", () => {
					const collapsed = sec.classList.toggle("is-collapsed");
					fold.textContent = collapsed ? "▸" : "▾";
					this.sectionCollapsed.set(title, collapsed);
				});
			}
			t.appendChild(document.createTextNode(title));
			for (const c of cards) if (c) body.appendChild(c);
			sec.appendChild(body);
			return sec;
		};

		// 空数据引导页：当月无任何变更时，给出上手引导而非一片空白
		if (data.entries.length === 0) {
			const guideCard = buildCard({
				icon: "sprout",
				title: "开始记录你的写作变动",
				content: (() => {
					const c = document.createElement("div");
					c.className = "vc-guide";
					c.createDiv({
						cls: "vc-guide-lead",
						text: "本月还没有任何变更记录。只要在库里新建或编辑笔记，仓库仪表盘 就会自动追踪它们，次日即可在看板看到趋势。",
					});
					const tips = c.createDiv({ cls: "vc-guide-tips" });
					const items: [string, string][] = [
						["pen-line", "新建或编辑任意笔记，次日即可在看板看到写作趋势"],
						["calendar-days", "贡献日历会逐日点亮，记录你的写作节奏"],
						["search", "用顶部筛选按「某天 / 状态」下钻查看明细"],
						["upload", "随时导出 Markdown 报告，或发布到 Git 留痕"],
					];
					for (const [ic, tx] of items) {
						const t = tips.createDiv({ cls: "vc-guide-tip" });
						const gi = t.createSpan({ cls: "vc-guide-ico" });
						t.createSpan({ cls: "vc-guide-txt", text: tx });
					}
					return c;
				})(),
			});
			guideCard.classList.add("vc-guide-card");
			if (!(await this.rafAppend(seq, zoneDash, section("快速上手", [guideCard])))) return;
		}

		// 概览与画像（仓库变动聚合）：仓库概况卡已归入下方「仓库笔记仪表盘」区（默认折叠）
		const markupCard = await this.buildMarkupCard(monthAll);
		if (!this.isCurrent(seq)) return;
		if (
			!(await this.rafAppend(
				seq,
				zoneDash,
				section(
					"概览与画像",
					[digestCard, ins.overviewCard, ins.profileCard, ins.streakCard, ins.insightCard, markupCard],
					{
						sticky: true,
					},
				),
			))
		)
			return;



		// 本月摘要（日报/周报/活跃度）独立一区
		if (
			!(await this.rafAppend(
				seq,
				zoneDash,
				section("本月摘要", [ins.digestCard, ins.weeklyCard], { sticky: true }),
			))
		)
			return;
		// 年度增长趋势卡依赖 computeLiveWords（逐个读全库 md 算字数，很贵）。
		// 首屏只放占位，点按后才统计，不再后台无条件抢占主线程。
		const yearGrowthPh = this.lazyHeavyCard(
			seq,
			"bar-chart-3",
			"年度增长趋势",
			() => this.buildYearGrowthCard(src),
			"点按后再统计全库字数",
		);
		const trendSection = section(
			"活跃度趋势",
			[
				heatCard,
				trendCard,
				yearGrowthPh,
				dailyCard,
			],
			{ sticky: true },
		);
		if (!(await this.rafAppend(seq, zoneDash, trendSection))) return;
		// 重组 / 合并 / 拆分 卡：列出当月手动标记（及后续自动疑似）的合并、拆分、重组事件
		const reorgBody = this.renderReorgCard(month, events);
		const reorgCard = buildCard({
			icon: "git-merge",
			title: "重组 · 合并 · 拆分",
			content: reorgBody,
			cls: "vc-card-noclip vc-card-reorg",
		});
		// 重组卡可折叠：点击标题栏右侧箭头收起/展开正文；默认折叠避免大量检测结果撑满
		const reorgToggle = document.createElement("span");
		reorgToggle.className = "vc-card-collapse";
		reorgToggle.textContent = "▸"; // 默认折叠
		reorgToggle.title = "折叠 / 展开";
		reorgToggle.addEventListener("click", (e) => {
			e.stopPropagation();
			const collapsed = reorgCard.classList.toggle("vc-card-collapsed");
			reorgToggle.textContent = collapsed ? "▸" : "▾";
		});
		reorgCard.classList.add("vc-card-collapsed"); // 默认折叠
		reorgCard.querySelector(".vc-card-head")?.appendChild(reorgToggle);
		// 进入看板后自动跑一次疑似检测（受设置 autoSuspectDetect 控制；疑似绝不自动落标记）
		this.ensureSuspected();
		if (
			!(await this.rafAppend(
				seq,
				zoneDash,
				section(
					"写作洞察",
					[
						staleCard,
						dupCard,
						folderCard,
						reorgCard,
						topDaysCard,
						statusCard,
						topFilesCard,
						weekCard,
						magCard,
						hcCard,
						weekTrendCard,
						],
					{ sticky: true, collapsible: true },
				),
			))
		)
			return;

		// 重构链路卡：依据 frontmatter（来源 / 合并自 / 拆分至 / 移动至）重建文件归属关系。
		// 全库 frontmatter 扫描较重，边数据按 30s TTL 缓存，避免每次编辑触发的高频渲染反复扫盘。
		if (!this.lineageEdgesCache || Date.now() - this.lineageEdgesAt > 30_000) {
			this.lineageEdgesCache = buildLineageEdges(this.app);
			this.lineageEdgesAt = Date.now();
		}
		const lineageBody = buildRefactorLineage(this.app, this.lineageEdgesCache);
		const lineageCard = buildCard({
			icon: "link",
			title: "重构链路",
			content: lineageBody,
			cls: "vc-card-noclip",
		});
		const lineageToggle = document.createElement("span");
		lineageToggle.className = "vc-card-collapse";
		lineageToggle.textContent = "▸"; // 默认折叠
		lineageToggle.title = "折叠 / 展开";
		lineageToggle.addEventListener("click", (e) => {
			e.stopPropagation();
			const collapsed = lineageCard.classList.toggle("vc-card-collapsed");
			lineageToggle.textContent = collapsed ? "▸" : "▾";
		});
		lineageCard.classList.add("vc-card-collapsed"); // 默认折叠
		lineageCard.querySelector(".vc-card-head")?.appendChild(lineageToggle);
		if (
			!(await this.rafAppend(
				seq,
				zoneDash,
				section("重构链路", [lineageCard], { sticky: true, collapsible: true }),
			))
		)
			return;

		if (
			!(await this.rafAppend(
				seq,
				zoneOps,
				section("汇总与导出", [sixCard, exportCard, publishCard], { sticky: true }),
			))
		)
			return;

		// ⑧-e 库健康：散点图默认折叠且按需统计，不抢「今天该做什么」的首屏
		const scatterCard = this.lazyHeavyCard(
			seq,
			"stethoscope",
			"库健康 · 文件冷区",
			async () => {
				const hc = await this.ensureHotCold(src, monthAll);
				if (!hc) {
					return buildCard({
						icon: "heart-pulse",
						title: "库健康 · 文件冷区",
						content: buildEmptyState({ icon: "info", text: "暂无冷区数据" }),
					});
				}
				return (
					this.buildIdleScatterCard(hc.files) ??
					buildCard({
						icon: "heart-pulse",
						title: "库健康 · 文件冷区",
						content: buildEmptyState({ icon: "info", text: "暂无冷区文件" }),
					})
				);
			},
			"点按后再统计冷区文件",
		);
		if (scatterCard) {
			if (
				!(await this.rafAppend(
					seq,
					zoneOps,
					section("库健康 · 文件冷区", [scatterCard], { collapsible: true }),
				))
			)
				return;
		}

		// A·本地命令栏 + B·收件箱：归入「变动监管与导出」区，构成监管/操作入口
		const cmdBar = this.buildCommandBar();
		if (!(await this.rafInsertBefore(seq, zoneOps, cmdBar, zoneOps.firstChild))) return;
		const inbox = await this.buildInbox({
			suspected: this.suspected ?? [],
			massDels: ins.massDels,
			cache: this.cacheStats,
			goalPct: ins.pct,
			goalWord: ins.goalWord,
			netWords: ins.netWordsTotal,
			entries: data.entries,
			monthAll,
			todayISO,
		});
		if (!this.isCurrent(seq)) return;
		if (!(await this.rafInsertBefore(seq, zoneOps, inbox, zoneOps.firstChild))) return;

		// 仓库笔记仪表盘（默认折叠）：折叠时完全跳过 O(全库) 重算（概况 / treemap / 最近活跃），
		// 只显示一条纯文字摘要条，聚焦「仓库变动看板」时不再每次编辑都重算重灾区。
		if (!this.repoCollapsed) {
			const allFiles = this.app.vault.getFiles();
			const mdFiles = this.app.vault.getMarkdownFiles();
			if (!this.wordDataCache || Date.now() - this.wordDataAt > 30_000) {
				const fileWordData: { path: string; words: number }[] = [];
				for (const f of mdFiles) {
					const cache = this.app.metadataCache.getFileCache(f);
					const size = f.stat?.size ?? 0;
					const wc = (cache as any)?.wordCount ?? Math.max(0, Math.floor((size / 3) * 2));
					fileWordData.push({ path: f.path, words: wc });
				}
				this.wordDataCache = fileWordData;
				this.wordDataAt = Date.now();
			}
			const fileWordData = this.wordDataCache;
			const repoStatsCard = buildCard({ icon: "bar-chart-3", title: "仓库概况", content: this.renderRepoStats(), cls: "vc-card-noclip" });
			const wordRangeResult = calcWordRangeDist(fileWordData);
			const wordRangeWrap = document.createElement("div");
			wordRangeWrap.className = "vc-repo-wordrange";
			wordRangeWrap.appendChild(buildWordRangeDist(wordRangeResult.buckets, wordRangeResult.total, wordRangeResult.avgWords));
			repoStatsCard.querySelector(".vc-card-body")?.appendChild(wordRangeWrap);
			const treemapTree = buildTreemapTree(fileWordData);
			const treemapCard = buildCard({
				icon: "map",
				title: "文件夹分布图",
				content: buildTreemap(treemapTree, {
					sizeBy: "fileCount",
					maxDepth: 3,
					onDirClick: (path) => {
						const prefix = path ? path + "/" : "";
						const dirFiles = allFiles.filter((f) => f.path === path || f.path.startsWith(prefix));
						if (dirFiles.length === 0) {
							new Notice(`目录为空：${path || "根目录"}`);
							return;
						}
						this.openFileListModal(`文件夹：${path || "根目录"}（${dirFiles.length} 个文件）`, dirFiles, "file");
					},
					onFileClick: (path) => this.openPath(path),
				}),
				cls: "vc-card-noclip",
			});
			const statusCard = buildCard({
				icon: "book-open",
				title: "阅读状态分布",
				content: this.buildReadingStatusDist(),
			});
			const ratingCard = buildCard({
				icon: "star",
				title: "评分分布",
				content: this.buildRatingDist(),
			});
			const progressCard = buildCard({
				icon: "trending-up",
				title: "阅读进度分布",
				content: this.buildReadingProgressDist(),
			});
			const recentCard = buildCard({
				icon: "clock",
				title: "最近活跃文件",
				content: buildRecentActiveFiles(
					calcRecentFiles(allFiles, 10),
					(p) => this.openPath(p),
					(p) => {
						if (this.src) new FileHistoryModal(this.app, this.src, p, this.plugin.store).open();
					},
				),
				cls: "vc-card-noclip",
			});
			if (!(await this.rafAppend(seq, repoZone.body, section("仓库笔记分析", [repoStatsCard, statusCard, ratingCard, progressCard, treemapCard, recentCard], { sticky: true, collapsible: true })))) return;
			const totalWords = fileWordData.reduce((s, w) => s + w.words, 0);
			this.repoSummaryText = `仓库笔记：${allFiles.length} 个文件 · 约 ${Math.round(totalWords / 10000)}w 字 · ${mdFiles.length} 篇笔记`;
		}

		// 双缓冲：仅最新一次渲染继续上屏（顶栏已提前上屏，此处只做过期校验，不再整树替换）
		if (!this.isCurrent(seq)) return;

		// 首次渲染完成后标记：后续 render 不再播放入场动画，避免闪烁
		if (!this._renderedOnce) {
			this._renderedOnce = true;
			requestAnimationFrame(() => {
				const dash = this.contentEl.querySelector(".vc-dashboard");
				if (dash) dash.classList.add("is-rendered");
			});
		} else {
			// 非首次渲染：直接标记（DOM 已替换为新树）
			const dash = this.contentEl.querySelector(".vc-dashboard");
			if (dash) dash.classList.add("is-rendered");
		}

		// 返回顶部悬浮钮：滚动超过约一屏高度后淡入
		const backtop = document.createElement("div");
		backtop.className = "vc-backtop";
		backtop.setAttribute("aria-label", "返回顶部");
		backtop.textContent = "↑";
		backtop.addEventListener("click", () => {
			this.contentEl.scrollTo({ top: 0, behavior: "smooth" });
		});
		this.contentEl.appendChild(backtop);
		// 滚动监听：读 clientHeight 会触发强制同步布局；按帧节流（每帧最多一次），
		// 避免快速滚动时每个 scroll 事件都强制重排一次（BH-01 滚动卡顿）。
		let scrollTicking = false;
		const onScroll = () => {
			if (scrollTicking) return;
			scrollTicking = true;
			requestAnimationFrame(() => {
				scrollTicking = false;
				const show = this.contentEl.scrollTop > this.contentEl.clientHeight;
				backtop.classList.toggle("is-visible", show);
			});
		};
		this.contentEl.onscroll = onScroll;
		onScroll();
		this.contentEl.scrollTop = prevScroll;
	}

	/** 单次渲染内按月份的 entries 缓存（避免 loadYearDays 与 buildTrend 重复打后端）。 */
	private async renderInsightSection(d: DashDeps, curMonth: string, seq: number): Promise<InsightResult> {
		const { data, month, monthAll, pathEvents } = d;
		// ② 概览统计卡
		const netWordsTotal = sumNet(data.changes);
		const changedFiles = new Set(data.changes.map((c) => c.path)).size;
		let addedWords = 0;
		let reducedWords = 0;
		for (const c of data.changes) {
			const n = c.netWords ?? 0;
			if (n > 0) addedWords += n;
			else if (n < 0) reducedWords += -n;
		}
		// 5.2：上月/上上月/上上上月净字数（环比/漂移/同比共用），三笔独立取数并行（原串行 3 次 await），耗时≈最慢一项
		let prevChanges: FileChange[] = [];
		let prev2Changes: FileChange[] = [];
		let prev3Changes: FileChange[] = [];
		let prevNet = 0;
		if (this.src) {
			const [pc, pc2, pc3] = await Promise.all([
				this.src.getFileChanges({ month: shiftMonth(month, -1) }).catch(() => [] as FileChange[]),
				this.src.getFileChanges({ month: shiftMonth(month, -2) }).catch(() => [] as FileChange[]),
				this.src.getFileChanges({ month: shiftMonth(month, -3) }).catch(() => [] as FileChange[]),
			]);
			prevChanges = pc;
			prev2Changes = pc2;
			prev3Changes = pc3;
			for (const c of prevChanges) prevNet += c.netWords ?? 0;
		}
		const momText =
			prevNet === 0
				? netWordsTotal !== 0
					? "新起点"
					: ""
				: `${netWordsTotal >= prevNet ? "+" : ""}${Math.round(
						((netWordsTotal - prevNet) / Math.abs(prevNet)) * 100,
					)}%`;
		const overviewBody = buildStats(
			{
				entries: data.entries,
				workingCount: 0,
				netWordsTotal,
				changedFiles,
				addedWords,
				reducedWords,
				momText,
			},
			{
				hideZero: true,
				onItemClick: (key) => {
					// 字数类 → 变动日志：那里逐条列净字数，能直接对上「增字/减字/净字」这三个数。
					if (key === "addedWords" || key === "reducedWords" || key === "netWords") {
						if (!this.src) {
							new Notice("仓库仪表盘：后端不可用，无法打开变动日志");
							return;
						}
						new ChangelogLogModal(
							this.app,
							this.src,
							this.plugin.store,
							data.changes,
							undefined,
							month,
						).open();
						return;
					}
					// 文件/条数类 → 变动浏览器（左栏）：它自带月份与状态筛选，可继续按类型细分。
					void this.plugin.activateView(EXPLORER_VIEW_TYPE, "left").catch(() => {});
				},
			},
		);
		const overviewCard = buildCard({ icon: "trending-up", title: "概览统计", content: overviewBody });

		// ②-b 写作画像卡（升级：画像指标 + 最佳时段预测 + 主题漂移 + 关键词维度 + 目标进度环）
		// VC-R3：关键词漂移只读 metadataCache，取不到标签返回 null（UI 显示 —），不阻塞画像卡。
		const filesByPath = new Map(this.app.vault.getMarkdownFiles().map((f) => [f.path, f]));
		const keywordDrift = buildKeywordDrift({
			paths: monthAll.map((c) => c.path),
			prevPaths: prevChanges.map((c) => c.path),
			tagOf: (p) => {
				const f = filesByPath.get(p);
				return f ? getNoteTags(this.app, f) : [];
			},
		});
		const profileBody = buildWritingProfile(
			data.entries,
			monthAll,
			month,
			this.plugin.settings.monthlyWordGoal,
			this.plugin.settings.monthlyFileGoal,
			prevChanges,
			prev2Changes,
			keywordDrift,
		);
		const profileCard = buildCard({ icon: "pen-line", title: "写作画像", content: profileBody });
		// 主题漂移占比条点击下钻：打开该文件夹本月变动列表
		profileBody.querySelectorAll(".vc-drift-bar-row").forEach((row) => {
			const folder = row.getAttribute("data-folder");
			if (!folder) return;
			row.addEventListener("click", () => {
				new FolderChangesModal(
					this.app,
					folder,
					month,
					monthAll.filter((c) => topFolder(c.path) === folder),
				).open();
			});
		});

		// ②-c 写作打卡卡：连续/最长写作天数
		const streak = this.src?.getStreak ? await this.src.getStreak() : undefined;
		let streakCard: HTMLElement | null = null;
		if (streak) {
			const streakBody = document.createElement("div");
			streakBody.className = "vc-streak";
			const big = streakBody.createDiv({ cls: "vc-streak-big" });
			const flame = big.createSpan({ cls: "vc-streak-flame" });
			big.createSpan({ cls: "vc-streak-num", text: String(streak.current) });
			big.createSpan({ cls: "vc-streak-unit", text: " 天连续写作" });
			const sub = streakBody.createDiv({ cls: "vc-streak-sub" });
			sub.createSpan({
				text: `最长 ${streak.best} 天 · 累计活跃 ${streak.activeDays} 天`,
			});
			streakCard = buildCard({ icon: "flame", title: "写作打卡", content: streakBody });
		}

		// ②-e 本月小结卡（由右侧栏迁移而来）：连续/达标/环比 + 状态提醒 + 行动建议
		// ②-b 目标：字数目标 + 文件数目标并存；达标率分别算
		const goalWord = this.plugin.settings.monthlyWordGoal;
		const goalFile = this.plugin.settings.monthlyFileGoal;
		const pct = goalWord > 0 ? Math.round((netWordsTotal / goalWord) * 100) : 0;
		const addedFiles = data.changes.filter((c) => c.status === "added").length;
		const filePct = goalFile > 0 ? Math.round((addedFiles / goalFile) * 100) : 0;
		const todayStr = isoToday();
		const isCurMonth = month === curMonth;
		const dayOfMonth = Number(todayStr.slice(8, 10));
		// 上上上月数据（prev3Changes）已在上方与上月/上上月并行取到，供同比共用
		// ②-c 无目标同比：以过去 3 个月"同期"（截至同一自然日）净字数均值做基准
		let yoyBaseline: number | undefined;
		if (goalWord <= 0 && goalFile <= 0) {
			const samples = [prevChanges, prev2Changes, prev3Changes]
				.map((ch) => samePeriodNet(ch, month, dayOfMonth))
				.filter((v) => v > 0);
			if (samples.length) {
				yoyBaseline = samples.reduce((a, b) => a + b, 0) / samples.length;
			}
		}
		// ②-f 今日聚焦卡（无 AI 智能化）：模板化自然语言日报 + 异常删除警示 + 烂尾提醒
		let digestCard: HTMLElement | null = null;
		let weeklyCard: HTMLElement | null = null;
		// 超大删除信号（规则A 占比 ∪ 规则B 远超自身历史均值）：提升到 render 作用域，供 B·收件箱聚合
		let massDels: ReturnType<typeof detectMassDeletions> = [];
		if (isCurMonth) {
			// 异常删除：规则A（占比）∪ 规则B（远超该文档自身历史删除均值 N 倍）
			massDels = detectMassDeletions(monthAll, todayStr, {
				history: [...prevChanges, ...monthAll],
				meanMult: 3,
			});
			// 异常删除：同会话同文件同日只弹一次 Notice，避免每次渲染刷屏
			for (const m of massDels) {
				const key = `${todayStr}:${m.path}`;
				if (!notifiedDeletions.has(key)) {
					notifiedDeletions.add(key);
					new Notice(
						`仓库仪表盘：《${(m.path.split("/").pop() ?? m.path).replace(/\.md$/i, "")}》今日净减 ${fmtCount(m.lost)} 字，若非有意请查看版本历史 / 恢复快照`,
						8000,
					);
				}
			}
			const abandoned = detectAbandonedDrafts([...prevChanges, ...monthAll], todayStr);
			// 热点文档（活跃分 Top，用于"当前热点"行）
			const hotDocs = computeHotDocs([...prevChanges, ...monthAll], todayStr);
			// 沉睡文档（>60 天未动）改为点按加载：getStaleCached 会 stat 全库，不放首屏。
			const sleeping: { path: string; idleDays: number }[] = [];
			const digestBody = buildDailyDigest({
				monthChanges: monthAll,
				prevChanges,
				todayStr,
				massDeletions: massDels,
				abandoned,
				hotDocs,
				sleeping,
			onFileClick: (p) => this.openPath(p),
			onHistoryClick: (p) => new FileHistoryModal(this.app, this.src!, p, this.plugin.store).open(),
			pathEvents,
		});
			digestCard = buildCard({ icon: "sun", title: "今日聚焦", content: digestBody });
			const sleepSlot = digestBody.createDiv({
				cls: "vc-muted vc-digest-sleep",
				text: "沉睡提醒：点按后再统计（避免首屏全库 stat）",
			});
			const sleepBtn = document.createElement("button");
			sleepBtn.className = "vc-tool-btn";
			sleepBtn.textContent = "加载沉睡提醒";
			sleepSlot.appendChild(sleepBtn);
			sleepBtn.addEventListener("click", async () => {
				if (sleepBtn.disabled) return;
				sleepBtn.disabled = true;
				sleepBtn.textContent = "统计中…";
				try {
					const stale60 = await this.getStaleCached(60);
					if (!this.isCurrent(seq)) return;
					sleepSlot.empty();
					if (!stale60 || stale60.notes.length === 0) {
						sleepSlot.textContent = "沉睡提醒：近 60 天没有沉睡文档";
					} else {
						sleepSlot.appendText("沉睡提醒：");
						for (const n of stale60.notes.slice(0, 2)) {
							sleepSlot.appendText(` ${n.path}（${n.daysSince} 天）`);
						}
					}
				} catch {
					if (!this.isCurrent(seq)) return;
					sleepSlot.empty();
					sleepSlot.textContent = "沉睡提醒加载失败，请重试";
					sleepBtn.disabled = false;
					sleepBtn.textContent = "重试";
					sleepSlot.appendChild(sleepBtn);
				}
			});

			// ③ 本周回顾卡（无 AI 周报）：最近 7 天变更聚合 + 周环比 + 主要文档 + 类型构成
			const allForWeek = [...prevChanges, ...monthAll];
			const weekChanges = allForWeek.filter(
				(c) => daysAgo(c.timestamp.slice(0, 10), todayStr) <= 7,
			);
			const prevWeekChanges = allForWeek.filter((c) => {
				const a = daysAgo(c.timestamp.slice(0, 10), todayStr);
				return a >= 8 && a <= 14;
			});
			const weeklyHot = new Set(
				computeHotDocs(allForWeek, todayStr).map((h) => h.path),
			);
			const weeklyBody = buildWeeklyDigest({
				weekChanges,
				prevWeekChanges,
			todayStr,
			hotPaths: weeklyHot,
			onFileClick: (p) => this.openPath(p),
			pathEvents,
		});
			weeklyCard = buildCard({ icon: "calendar-days", title: "本周回顾", content: weeklyBody });
		}

		const topWeekday = this.topActiveWeekday(data.entries);
		const reminder = computeMonthlyReminder(
			data.entries,
			data.changes,
			prevChanges,
			todayStr,
			isCurMonth,
		);
		const insightBody = buildInsightContent({
			streakCurrent: streak?.current ?? 0,
			streakBest: streak?.best ?? 0,
			net: netWordsTotal,
			goal: goalWord,
			pct,
			goalFile,
			filesAdded: addedFiles,
			filePct,
			topWeekday,
			momText,
			reminder,
			// 月末线性预测（无 AI）：字数目标 > 文件目标 > 无目标时同比过去3月
			forecast: isCurMonth
				? forecastMonthText({
						net: netWordsTotal,
						files: addedFiles,
						goalWord,
						goalFile,
						todayStr,
						month,
						yoyBaseline,
					})
				: "",
			suggestions: buildMonthlySuggestions({
				entries: data.entries,
				net: netWordsTotal,
				goal: goalWord,
				pct,
				goalFile,
				filesAdded: addedFiles,
				filePct,
				streakCurrent: streak?.current ?? 0,
				momText,
				todayStr,
				isCurMonth,
			}),
		});
		const insightCard = buildCard({ icon: "trending-up", title: "本月小结", content: insightBody });

		// 变动文件趋势（本周 vs 上周）：取 [上月, 本月] 合并覆盖最近两个自然周
		const trendData = gatherWeekTrendData([...prevChanges, ...monthAll], todayStr);

		return { overviewCard, profileCard, streakCard, digestCard, weeklyCard, insightCard, trendData, massDels, netWordsTotal, pct, goalWord };
	}

	private renderTopCard(
		store: ChangelogStore,
		month: string,
		curMonth: string,
		src: ChangeSource | null,
		data: Awaited<ReturnType<typeof loadMonth>>,
	): HTMLElement {
		const prev = document.createElement("button");
		prev.className = "vc-nav";
		setIcon(prev, "chevron-left");
		prev.addEventListener("click", () => {
			this.contextualHint = undefined;
			store.setMonth(shiftMonth(month, -1));
		});
		const title = document.createElement("span");
		title.className = "vc-month-title";
		title.textContent = monthLabel(month);
		const next = document.createElement("button");
		next.className = "vc-nav";
		setIcon(next, "chevron-right");
		next.addEventListener("click", () => {
			this.contextualHint = undefined;
			store.setMonth(shiftMonth(month, 1));
		});
		const badge = document.createElement("span");
		badge.className = "vc-badge";
		badge.textContent = src ? (src.type === "git" ? "Git 后端" : "快照后端") : "无后端";

		// C·Live 打磨：脉冲点 + 「最后刷新于 HH:MM」—— 一眼看出数据新鲜度
		const nowTs = new Date();
		const pulse = document.createElement("span");
		pulse.className = "vc-pulse";
		pulse.title = "数据已是最新";
		this.lastRenderAt = nowTs;
		const hh = String(nowTs.getHours()).padStart(2, "0");
		const mm = String(nowTs.getMinutes()).padStart(2, "0");
		const refreshTime = document.createElement("span");
		refreshTime.className = "vc-refresh-time";
		refreshTime.textContent = `最后刷新于 ${hh}:${mm}`;

		// C·Live 打磨：本地语义「今日未记录」徽章（替代 git 待提交红点）
		const todayISO = dateKey(nowTs);
		const recordedToday = (data.entries ?? []).some((e) => e.date === todayISO);
		const todayBadge = document.createElement("span");
		todayBadge.className = "vc-badge " + (recordedToday ? "vc-recorded" : "vc-unrecorded");
		todayBadge.textContent = recordedToday ? "今日已记录" : "今日未记录";

		const refresh = document.createElement("button");
		refresh.className = "vc-nav vc-refresh";
		setIcon(refresh, "refresh-cw");
		// 巡检（2026-10-30）：同上，纯图标要有说明（触摸端没有 hover）
		refresh.setAttribute("title", "重新读取（刷新数据）");
		refresh.setAttribute("aria-label", "重新读取（刷新数据）");
		refresh.addEventListener("click", () => store.refresh());

		const headerBody = document.createElement("div");
		headerBody.className = "vc-header-row";
		headerBody.append(prev, title, next);
		if (month !== curMonth) {
			const todayBtn = document.createElement("button");
			todayBtn.className = "vc-nav vc-today";
			todayBtn.textContent = "回到本月";
			todayBtn.addEventListener("click", () => {
				this.contextualHint = undefined;
				store.setMonth(curMonth);
			});
			headerBody.append(todayBtn);
		}
		// 顶栏「待处理 N」：此处只放占位，buildInbox 异步算完条目数后回填。
		const inboxBadge = document.createElement("span");
		inboxBadge.className = "vc-badge vc-clickable";
		inboxBadge.textContent = "待处理 …";
		inboxBadge.title = "本地提醒收件箱 · 点击跳转";
		inboxBadge.addEventListener("click", () => {
			const el = this.contentEl.querySelector(".vc-inbox");
			if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
			else new Notice("当前没有待处理的本地提醒");
		});
		this.inboxBadgeEl = inboxBadge;

		headerBody.append(badge, todayBadge, pulse, refreshTime, refresh, inboxBadge);
		// 缓存大小（已在 render 顶部 await 取得，同步渲染）
		const cs = this.cacheStats;
		headerBody.createSpan({
			cls: "vc-cache-size",
			text: cs ? `缓存 ${formatBytes(cs.totalBytes)}` : "缓存 —",
		});
		return buildCard({ icon: "bar-chart-3", title: "指挥中心", content: headerBody });
	}

	private renderContribCard(d: DashDeps, yearDays: Map<string, number>): HTMLElement {
		const { store, state, month } = d;
		// BH-01：日历本体可独立重画 —— 点「年 / 月」只换这张卡的内容，
		// 不再走 this.render() 重建整个看板（原实现每次点年都要重取 12 个月 +
		// 重建 20+ 张卡 + 整树替换 → 用户看到的「闪一下才变」「卡一下」都来自这里）。
		const buildHeatBody = (): HTMLElement =>
			buildContribCalendar(
				yearDays,
				(day) => store.setDayFilter(day),
				state.dayFilter,
				this.contribView === "month"
					? { focusMonth: month, palette: this.plugin.settings.heatColorMode }
					: { palette: this.plugin.settings.heatColorMode },
			);
		const heatBody = buildHeatBody();
		const contribActions = document.createElement("div");
		const yearBtn = contribActions.createEl("button", {
			text: "年",
			cls: "vc-toggle-btn" + (this.contribView === "year" ? " is-active" : ""),
		});
		const monthBtn = contribActions.createEl("button", {
			text: "月",
			cls: "vc-toggle-btn" + (this.contribView === "month" ? " is-active" : ""),
		});
		const zoomBtn = contribActions.createEl("button", {
			text: "放大",
			cls: "vc-toggle-btn",
			title: "放大查看本月贡献日历",
		});
		zoomBtn.addEventListener("click", () => this.openMonthZoom(month, yearDays, state.dayFilter));
		const card = buildCard({
			icon: "calendar-days",
			title: "贡献日历",
			content: heatBody,
			actions: [contribActions],
		});
		// 局部更新：只换日历本体，板上其余卡片原地不动（不再整树替换）
		const setView = (view: "year" | "month"): void => {
			if (this.contribView === view) return; // 已在该视图 → 什么都不做（原来会白闪一下）
			this.contribView = view;
			yearBtn.classList.toggle("is-active", view === "year");
			monthBtn.classList.toggle("is-active", view === "month");
			const bodyEl = card.querySelector<HTMLElement>(".vc-card-body");
			if (!bodyEl) return;
			bodyEl.empty();
			bodyEl.appendChild(buildHeatBody());
		};
		yearBtn.addEventListener("click", () => setView("year"));
		monthBtn.addEventListener("click", () => setView("month"));
		return card;
	}

	private renderTrendCard(d: DashDeps, goalWord: number): HTMLElement {
		const { data, month, store } = d;
		const trendToggle = document.createElement("button");
		trendToggle.className = "vc-card-action-btn";
		trendToggle.textContent = this.trendMode === "count" ? "按字数" : "按文件数";
		trendToggle.addEventListener("click", () => {
			this.trendMode = this.trendMode === "count" ? "words" : "count";
			this.render();
		});
		// 日均目标参考线：月字数目标 ÷ 当月天数（仅字数模式绘制）
		const [ty, tm] = month.split("-").map(Number);
		const daysInSelMonth = new Date(ty, tm, 0).getDate();
		const trendBody = buildTrendChart(
			data.entries,
			data.changes,
			month,
			this.trendMode,
			(day) => store.setDayFilter(day),
			goalWord > 0 ? goalWord / daysInSelMonth : undefined,
		);
		return buildCard({
			icon: "trending-down",
			title: "本月趋势",
			content: trendBody,
			actions: [trendToggle],
		});
	}

	private renderDailyCard(d: DashDeps): HTMLElement {
		const { data, month, state, store } = d;
		const dayAddedWords = new Map<string, number>();
		const dayDeletedWords = new Map<string, number>();
		for (const c of data.changes) {
			const day = c.timestamp.slice(0, 10);
			const nw = c.netWords ?? 0;
			if (nw >= 0) dayAddedWords.set(day, (dayAddedWords.get(day) ?? 0) + nw);
			else dayDeletedWords.set(day, (dayDeletedWords.get(day) ?? 0) + -nw);
		}
		const dailyBody = buildDailyReportCard(data.entries, dayAddedWords, dayDeletedWords, month, state.dayFilter, (day) => {
			if (day) store.setDayFilter(day);
			else store.clearFilters();
		});
		const dailyActions: HTMLElement[] = [];
		dailyActions.push(
			buildStatusFilterBar(state.statusFilter, (s) => store.setStatusFilter(s)),
		);
		if (state.dayFilter) {
			const clear = document.createElement("button");
			clear.className = "vc-card-action-btn";
			clear.textContent = `✕ 仅看 ${state.dayFilter.slice(5)}`;
			clear.addEventListener("click", () => store.clearFilters());
			dailyActions.push(clear);
		}
		return buildCard({
			icon: "calendar",
			title: "日报表",
			content: dailyBody,
			actions: dailyActions,
		});
	}

	private async renderSixCard(month: string): Promise<HTMLElement> {
		const sixBody = await this.buildTrend(month);
		return buildCard({ icon: "bar-chart-3", title: "近半年对比", content: sixBody });
	}

	/**
	 * 导出入口卡：导出功能已合并进「增量导出 · 暂存区」（git 式时间线 + 增量导出 + 多格式区间导出）。
	 * 看板只留一个跳转入口，避免重复维护两套导出 UI，也少一片首屏要渲染的表单。
	 */
	private buildExportEntryCard(): HTMLElement {
		const body = document.createElement("div");
		body.className = "vc-export-center";
		const last = this.plugin.exportHistory.getAll()[0];
		body.createDiv({
			cls: "vc-export-hint",
			text: last
				? `上次导出：${last.from} → ${last.to}（${last.count} 个文档）`
				: "导出已迁入「增量导出 · 暂存区」：时间线 + 增量导出 + 多格式区间导出。",
		});
		// 三个入口并排：跳转暂存区 / 直接看记录 / 上次之后续做增量（补齐「被移走」的感觉）
		const row = body.createDiv({ cls: "vc-export-btns" });
		const open = row.createEl("button", { cls: "vc-export-staging-btn", text: "打开暂存区 →" });
		open.title = "打开「增量导出 · 暂存区」，那里有导出时间线、增量导出与按区间多格式导出";
		open.addEventListener("click", () => {
			void this.plugin.activateView(STAGING_VIEW_TYPE, "right").catch(() => {});
		});
		const rec = row.createEl("button", { cls: "vc-export-staging-btn", text: "记录" });
		rec.title = "查看最近导出记录（区间、产物路径、归档内文件清单）";
		rec.addEventListener("click", () => {
			new ExportRecordsModal(this.app, this.plugin.exportHistory.getAll()).open();
		});
		const inc = row.createEl("button", { cls: "vc-export-staging-btn", text: "⏭ 上次之后" });
		inc.title = "从上次导出的次日开始，补做区间增量导出";
		inc.addEventListener("click", () => {
			if (!last) {
				new Notice("还没有导出记录，先用「打开暂存区」做一次增量导出");
				return;
			}
			const from = nextDay(last.to);
			void import("../ui/export-range-modal").then((m) =>
				new m.ExportRangeModal(this.app, this.plugin, this.plugin.changeSource!, { from }).open(),
			);
		});
		return buildCard({ icon: "upload", title: "导出", content: body });
	}

	private async renderPublishCard(
		src: ChangeSource | null,
		store: ChangelogStore,
	): Promise<HTMLElement | null> {
		if (!src || src.type !== "git") return null;
		const getFiles = src.getWorkingFiles;
		const working = getFiles ? await getFiles.call(src) : [];
		const canPush = typeof src.push === "function";
		const publish = buildPublishSection({
			workingFiles: working,
			canPush,
			onCommit: async (msg: string) => {
				if (src && src.commit) {
					const n = new Notice("仓库仪表盘：提交中…", 0);
					try {
						await src.commit(msg);
						store.refresh();
						n.setMessage("仓库仪表盘：已提交");
						setTimeout(() => n.hide(), 1500);
					} catch (e) {
						n.setMessage(
							"仓库仪表盘：提交失败 - " +
								(e instanceof Error ? e.message : String(e)),
						);
						setTimeout(() => n.hide(), 4000);
					}
				}
			},
			onPush: async () => {
				if (src && src.push) {
					const n = new Notice("仓库仪表盘：推送中…", 0);
					try {
						await src.push();
						store.refresh();
						n.setMessage("仓库仪表盘：已推送");
						setTimeout(() => n.hide(), 1500);
					} catch (e) {
						n.setMessage(
							"仓库仪表盘：推送失败 - " +
								(e instanceof Error ? e.message : String(e)),
						);
						setTimeout(() => n.hide(), 4000);
					}
				}
			},
			// 提交 / 推送的二次确认（v2026.11.03，P1-3）。
			// 以前是单击即执行：真实库工作区常有大量未提交改动，一次误点就全提交了；
			// push 更会把内容上传到远端。确认框写清「几个文件 / 提交信息 / 是否推送」。
			confirm: async (msg: string, willPush: boolean) => {
				const n = working.length;
				if (n === 0) {
					return confirmAction(this.app, "当前没有待提交的改动。", {
						title: "无需提交",
						confirmText: "知道了",
					});
				}
				const byStatus = { added: 0, modified: 0, deleted: 0, renamed: 0 };
				for (const w of working) {
					if (w.status in byStatus) byStatus[w.status]++;
				}
				const head =
					`将提交 ${n} 个文件` +
					`（新增 ${byStatus.added} · 修改 ${byStatus.modified}` +
					` · 删除 ${byStatus.deleted} · 重命名 ${byStatus.renamed}）`;
				const shown = working.slice(0, 8);
				const list = shown
					.map((w) => `${statusSymbol(w.status)} ${w.path}`)
					.join("\n");
				const more = n > shown.length ? `\n… 另有 ${n - shown.length} 个文件` : "";
				const body =
					`${head}\n\n提交信息：${msg}\n\n${list}${more}` +
					(willPush
						? `\n\n注意：提交后还会**推送到远端**，远端会收到这批内容。`
						: `\n\n（只提交到本地 git，不会上传）`);
				return confirmAction(this.app, body, {
					title: willPush ? "确认提交并推送" : "确认提交",
					confirmText: willPush ? "提交并推送" : "提交",
					cancelText: "取消",
				});
			},
		});
		return buildCard({ icon: "rocket", title: "发布到 Git", content: publish });
	}

	private renderReorgCard(month: string, events: ChangelogEvent[]): HTMLElement {
		return buildReorgCard(
			this.app,
			month,
			events,
			{ suspected: this.suspected ?? null, detecting: this.detecting },
			{
				onAdd: (ev) => {
					void this.plugin.events.add(ev).then(() => this.render());
				},
				onDelete: (id) => {
					void this.plugin.events.remove(id).then(() => this.render());
				},
				onDetect: () => {
					this.suspected = undefined;
					void this.runDetection();
				},
			onConfirm: (ev) => {
				// 先弹执行预览（二次确认），执行成功才落 confirmed 标记（护栏：确认才动文件）
				new ReorgPreviewModal(this.app, ev, async (e) => {
					const ok = await runReorgWithNotice(e, this.app);
					if (!ok) return; // 执行失败不落标记
					void this.plugin.events
						.add({ ...e, status: "confirmed" })
						.then(() => {
							this.suspected = (this.suspected ?? []).filter((x) => x.id !== e.id);
							this.render();
						});
				}).open();
			},
				onIgnore: (ev) => {
					void this.plugin.events
						.add({ ...ev, status: "ignored" })
						.then(() => {
							this.suspected = (this.suspected ?? []).filter((e) => e.id !== ev.id);
							this.render();
						});
				},
			},
		);
	}

	private cachedMonthEntries(m: string): Promise<DayEntry[]> {
		// key 必须带 refreshSignal：否则刷新后贡献日历 / 趋势仍吃旧 Promise，永远不失效。
		const key = `${m}|${this.plugin.store.getState().refreshSignal}`;
		const hit = this.monthCache.get(key);
		if (hit) return hit;
		const p = this.src ? this.src.getMonthEntries(m) : Promise.resolve([] as DayEntry[]);
		this.monthCache.set(key, p);
		// LRU 近似：超出上限淘汰最早插入月份，避免内存无限增长（6.6）
		if (this.monthCache.size > 64) {
			const oldest = this.monthCache.keys().next().value;
			if (oldest !== undefined) this.monthCache.delete(oldest);
		}
		return p;
	}

	private async loadYearDays(anchorMonth: string): Promise<Map<string, number>> {
		const map = new Map<string, number>();
		// 12 个月并行取：原实现串行 await，首开等于多等 11 次后端往返（看板卡顿热点之一）。
		// cachedMonthEntries 以月份为 key 缓存，并发下同一月份也只会真正打一次后端。
		const months = Array.from({ length: 12 }, (_, k) => shiftMonth(anchorMonth, -(11 - k)));
		const all = await Promise.all(months.map((m) => this.cachedMonthEntries(m)));
		for (const entries of all) {
			for (const e of entries) {
				map.set(e.date, (map.get(e.date) ?? 0) + e.totalChanges);
			}
		}
		return map;
	}

	/** 打开文件：存在则打开，否则打开该文件的历史对比。 */
	/** 打开文件列表模态框：显示一组文件或标签，点击可打开。 */
	private openFileListModal(title: string, items: (TFile | string)[], mode: "file" | "tag"): void {
		new FileListModal(this.app, title, items, mode).open();
	}

	// 导出重复判重（区间重叠 + 内容指纹）已抽到 `ui/export-dup.ts`：
	// 「按区间导出」弹窗用它做「这些自上次导出未变」的预警（T7）；原看板里的私有副本已删除。

	private openPath(path: string): void {
		// 仓库外部绝对路径（自定义导出目录指向 vault 外）：用系统文件管理器打开，
		// Obsidian 无法在编辑区打开 vault 外文件
		const isAbsolute = /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith("/");
		if (isAbsolute) {
			try {
				// eslint-disable-next-line @typescript-eslint/no-var-requires
				const { shell } = require("electron");
				shell.openPath(path);
				return;
			} catch {
				new Notice("Vault Changelog：无法打开外部文件（仅桌面端支持）");
				return;
			}
		}
		// ZIP 等二进制文件：Obsidian 无法在编辑区渲染，用系统文件管理器打开所在目录
		if (path.toLowerCase().endsWith(".zip")) {
			try {
				// eslint-disable-next-line @typescript-eslint/no-var-requires
				const { shell } = require("electron");
				const adapter = this.app.vault.adapter;
				if ("basePath" in adapter && typeof (adapter as any).basePath === "string") {
					const fullPath = (require("path") as any).join((adapter as any).basePath, path);
					shell.openPath(fullPath);
					new Notice("已在文件管理器中打开 ZIP 所在位置");
					return;
				}
			} catch (e) {
			  // 桌面端打开失败时落到下面的移动端回退提示
			  swallow('views/changelog-dashboard-view:silent', e)
			}
			// 移动端（无 basePath / 无 electron）：Obsidian 无法打开二进制，提示路径并复制到剪贴板
			navigator.clipboard?.writeText(path).catch(() => {});
			new Notice(`ZIP 已导出：${path}（路径已复制，请在系统文件管理器中粘贴查看）`, 8000);
			return;
		}
		const file = this.app.vault.getAbstractFileByPath(path);
		if (file) {
			this.app.workspace.getLeaf(false).openFile(file as any);
			return;
		}
		new FileHistoryModal(this.app, this.src!, path, this.plugin.store).open();
	}

	// ==================== 仓库概况统计 ====================
	/**
	 * 扫描当前 vault 结构，生成仓库管理统计卡片：
	 * 总文件/文件夹数、字数分布、标签统计、空文件/短文件、大文件 TOP。
	 * 纯前端扫描，不依赖后端快照/git。
	 */
	private renderRepoStats(): HTMLElement {
		const mdFiles = this.app.vault.getMarkdownFiles();
		const allFiles = this.app.vault.getFiles();
		const folders = new Set<string>();
		for (const f of allFiles) {
			const dir = f.path.substring(0, f.path.lastIndexOf("/"));
			if (dir) folders.add(dir);
		}

		// 字数来源：优先复用 doRender 已算好的类级缓存（this.wordDataCache），
		// 避免与「字数范围分布」重复全库 getFileCache 扫描（看板卡顿主因之一）。
		const wordMap = new Map<string, number>();
		if (this.wordDataCache) {
			for (const w of this.wordDataCache) wordMap.set(w.path, w.words);
		}

		// 字数分桶（与看板「字数范围分布」横条图共用统一口径 WORD_BUCKETS）
		const bucketDefs = WORD_BUCKETS.map((b) => ({ label: b.label, max: b.max }));
		const bucketFiles: TFile[][] = bucketDefs.map(() => []);
		const emptyFiles: TFile[] = [];
		const shortFiles: TFile[] = []; // <1000字
		type FileSizeEntry = { file: TFile; words: number; bytes: number };
		const topLarge: FileSizeEntry[] = [];

		// 标签收集
		const tagSet = new Set<string>();
		const topLevelTags = new Set<string>();
		// 顶层标签 → 命中的文件列表（用于点击下钻）
		const tagFileMap = new Map<string, TFile[]>();
		// 顶层标签 → 累计字数（用于按权重排序/展示）
		const tagWordMap = new Map<string, number>();

		for (const f of mdFiles) {
			const cache = this.app.metadataCache.getFileCache(f);
			const wc =
				wordMap.get(f.path) ??
				Math.max(0, Math.floor((f.stat?.size ?? 0) / 3) * 2);
			const bytes = f.stat?.size ?? 0;

			// 字数分桶
			let placed = false;
			for (let i = 0; i < bucketDefs.length; i++) {
				if (wc < bucketDefs[i].max) { bucketFiles[i].push(f); placed = true; break; }
			}
			if (!placed) bucketFiles[bucketDefs.length - 1].push(f);

			// 空文件：0字节 或 无字数
			if (bytes === 0 || wc === 0) { emptyFiles.push(f); }

			// 短文件（>0 且 <1000）
			if (wc > 0 && wc < 1000) shortFiles.push(f);

			// 大文件 TOP10
			topLarge.push({ file: f, words: wc, bytes });
			if (topLarge.length > 12) {
				topLarge.sort((a, b) => b.words - a.words);
				topLarge.splice(10);
			}

			// 标签提取（取顶层标签做聚合，避免 #a/b 与 #a/c 被拆散）
			const fileTops = new Set<string>();
			if (cache?.frontmatter?.tags) {
				const tags: string | string[] = cache.frontmatter.tags;
				const arr = Array.isArray(tags) ? tags : [tags];
				for (const t of arr) {
					tagSet.add(t);
					const top = t.includes("/") ? t.split("/")[0] : t;
					fileTops.add(top);
					topLevelTags.add(top);
				}
			}
			if (cache?.tags) {
				for (const t of cache.tags) {
					tagSet.add(t.tag);
					const top = t.tag.includes("/") ? t.tag.split("/")[0] : t.tag;
					fileTops.add(top);
					topLevelTags.add(top);
				}
			}
			// 按顶层标签累计文件数与字数
			for (const top of fileTops) {
				const fl = tagFileMap.get(top) ?? [];
				fl.push(f);
				tagFileMap.set(top, fl);
				tagWordMap.set(top, (tagWordMap.get(top) ?? 0) + wc);
			}
		}

		topLarge.sort((a, b) => b.words - a.words);

		const body = document.createElement("div");
		body.className = "vc-repo-stats";

		// 局部工具：格式化字数（w=万）
		const formatWords = (n: number): string => {
			if (n >= 10000) return `${(n / 10000).toFixed(1)}w`;
			return n.toLocaleString();
		};
		// 局部工具：相对时间
		const timeAgo = (date: Date): string => {
			const sec = Math.floor((Date.now() - date.getTime()) / 1000);
			if (sec < 60) return "刚刚";
			if (sec < 3600) return `${Math.floor(sec / 60)}分钟前`;
			if (sec < 86400) return `${Math.floor(sec / 3600)}小时前`;
			if (sec < 604800) return `${Math.floor(sec / 86400)}天前`;
			if (sec < 2592000) return `${Math.floor(sec / 604800)}周前`;
			return date.toLocaleDateString("zh-CN", { month: "short", day: "numeric" });
		};

		// ── 概览行：4 个基础数字卡片（仿 Obsidian Stats 风格）──
		const overviewRow = body.createDiv({ cls: "vc-repo-overview-cards" });

		const makeCard = (
			icon: string,
			label: string,
			value: string | number,
			sub?: string,
			onClick?: () => void,
		) => {
			const card = overviewRow.createDiv({ cls: "vc-repo-stat-card" + (onClick ? " clickable" : "") });
			const iconEl = card.createDiv({ cls: "vc-repo-card-icon" });
			setIcon(iconEl, icon);
			const cardBody = card.createDiv({ cls: "vc-repo-card-body" });
			cardBody.createDiv({ cls: "vc-repo-card-value", text: String(value) });
			cardBody.createDiv({ cls: "vc-repo-card-label", text: label });
			if (sub) cardBody.createDiv({ cls: "vc-repo-card-sub", text: sub });
			if (onClick) card.addEventListener("click", onClick);
			return card;
		};

		makeCard("folder", "文件夹", folders.size);
		makeCard("file-text", "笔记", mdFiles.length, `非笔记 ${allFiles.length - mdFiles.length}`);
		makeCard("hash", "标签", tagSet.size, `一级 ${topLevelTags.size}`, () => {
			this.openFileListModal(`全部标签（${tagSet.size} 个）`, Array.from(tagSet).sort(), "tag");
		});
		makeCard("alert-circle", "需关注", emptyFiles.length + shortFiles.length, `${emptyFiles.length} 空 · ${shortFiles.length} 短`, () => {
			this.openFileListModal("空文件（0字节或无正文）", emptyFiles, "file");
		});

		// ── 仓库规模行：总字数 / 总大小 / 平均字数 / 最近修改 ──
		// 复用上方 wordMap（来自类级 wordDataCache），避免对全库再次 getFileCache 扫描。
		let totalWords = 0;
		let totalBytes = 0;
		for (const f of mdFiles) {
			totalWords += wordMap.get(f.path) ?? Math.max(0, Math.floor((f.stat.size / 3) * 2));
			totalBytes += f.stat.size;
		}
		const avgWords = mdFiles.length > 0 ? Math.round(totalWords / mdFiles.length) : 0;

		const scaleRow = body.createDiv({ cls: "vc-repo-scale-row" });
		scaleRow.createDiv({ cls: "vc-repo-scale-item" })
			.createDiv({ cls: "vc-repo-scale-value", text: formatWords(totalWords) });
		scaleRow.lastElementChild?.createDiv({ cls: "vc-repo-scale-label", text: "总字数" });

		scaleRow.createDiv({ cls: "vc-repo-scale-item" })
			.createDiv({ cls: "vc-repo-scale-value", text: formatBytes(totalBytes) });
		scaleRow.lastElementChild?.createDiv({ cls: "vc-repo-scale-label", text: "总大小" });

		scaleRow.createDiv({ cls: "vc-repo-scale-item" })
			.createDiv({ cls: "vc-repo-scale-value", text: formatWords(avgWords) });
		scaleRow.lastElementChild?.createDiv({ cls: "vc-repo-scale-label", text: "平均字数" });

		// 最近修改时间
		if (mdFiles.length > 0) {
			const sorted = [...mdFiles].sort((a, b) => b.stat.mtime - a.stat.mtime);
			const latest = sorted[0];
			const ago = timeAgo(new Date(latest.stat.mtime * 1000));
			const recentItem = scaleRow.createDiv({ cls: "vc-repo-scale-item vc-clickable" });
			recentItem.createDiv({ cls: "vc-repo-scale-value", text: ago, title: latest.name });
			recentItem.createDiv({ cls: "vc-repo-scale-label", text: "最近修改" });
			recentItem.addEventListener("click", () => this.openPath(latest.path));
		}

		// ── 字数分布：6 档卡片横排 ──
		const distSection = body.createDiv();
		distSection.createDiv({ cls: "vc-repo-dist-title", text: "字数分布" });
		const cardsRow = distSection.createDiv({ cls: "vc-repo-dist-cards" });

		for (let i = 0; i < bucketDefs.length; i++) {
			const b = bucketDefs[i];
			const count = bucketFiles[i].length;
			const card = cardsRow.createDiv({
				cls:
					"vc-repo-dist-card" +
					(count > 0 ? " vc-repo-dist-active" : "") +
					` vc-dist-${i + 1}`,
			});
			card.createDiv({ cls: "vc-repo-dist-count", text: String(count) });
			card.createDiv({ cls: "vc-repo-dist-label", text: b.label });
			if (count > 0) {
				card.addEventListener("click", () => {
					this.openFileListModal(
						`字数 ${b.label.replace(">", "").replace("-", "~")}（${count} 个文件）`,
						bucketFiles[i],
						"file",
					);
				});
			}
		}

		// ── 大文件 TOP 10（移动端只显示前 5 条） ──
		if (topLarge.length > 0) {
			const isMobile = isMobileView();
			const limit = isMobile ? 5 : 10;
			const largeSec = body.createDiv({ cls: "vc-repo-large-section" });
			largeSec.createDiv({ cls: "vc-repo-dist-title", text: `大文件 TOP ${Math.min(topLarge.length, limit)}` });
			for (const e of topLarge.slice(0, limit)) {
				const row = largeSec.createDiv({ cls: "vc-repo-large-row" });
				const name = row.createSpan({ cls: "vc-repo-large-name vc-clickable", text: e.file.name });
				name.title = e.file.path;
				name.addEventListener("click", () => this.openPath(e.file.path));
				row.createSpan({
					cls: "vc-repo-large-size",
					text: `${e.words.toLocaleString()} 字 / ${(e.bytes / 1024).toFixed(1)} KB`,
				});
			}
		}

		// ── 标签分布：横向条形（非矩形树图，移动端友好，点击下钻文件）──
		if (topLevelTags.size > 0) {
			const tagSec = body.createDiv({ cls: "vc-repo-tag-section" });
			const tagTitle = tagSec.createDiv({ cls: "vc-repo-dist-title" });
			tagTitle.createSpan({ text: "标签分布" });
			tagTitle.createSpan({
				cls: "vc-repo-tag-total",
				text: `${tagSet.size} 个标签 · 顶层 ${topLevelTags.size}`,
			});

			// 按文件数降序
			const tagEntries = Array.from(tagFileMap.entries())
				.map(([tag, files]) => ({ tag, files, words: tagWordMap.get(tag) ?? 0 }))
				.sort((a, b) => b.files.length - a.files.length);
			const isMobile = isMobileView();
			// BH-02：原来折叠只在桌面生效（`!isMobile && ...`），**移动端标签再多也全展开**，
			// 手机上标签一多直接把整页拉爆。现在两端都折叠，默认只显示 Top N；
			// 手机屏幕更小，阈值也更小（8），点「展开全部」再看其余。
			const DEFAULT_SHOW = isMobile ? 8 : 12;
			const collapsed = tagEntries.length > DEFAULT_SHOW;
			const renderTags = (entries: typeof tagEntries) => {
				for (const { tag, files, words } of entries) {
					const row = tagSec.createDiv({ cls: "vc-repo-tag-row vc-clickable" });
					const head = row.createDiv({ cls: "vc-repo-tag-head" });
					const nameEl = head.createSpan({ cls: "vc-repo-tag-name", text: "#" + tag });
				// BX-03：名字过长会被两行截断，加 title 保证悬停仍能看全名
				nameEl.title = "#" + tag;
					head.createSpan({ cls: "vc-repo-tag-count", text: `${files.length}` });
					const track = row.createDiv({ cls: "vc-repo-tag-track" });
					const bar = track.createDiv({ cls: "vc-repo-tag-bar" });
					bar.style.width = `${Math.max(4, Math.round((files.length / maxCount) * 100))}%`;
					const foot = row.createDiv({ cls: "vc-repo-tag-foot" });
					foot.createSpan({ cls: "vc-repo-tag-words", text: formatWords(words) + " 字" });
					row.title = `点击查看 #${tag} 下的 ${files.length} 个文件`;
					row.addEventListener("click", () => {
						this.openFileListModal(
							`标签 #${tag}（${files.length} 个文件）`,
							files,
							"file",
						);
					});
				}
			};
			const maxCount = tagEntries.length ? tagEntries[0].files.length : 1;
			const initialTags = collapsed ? tagEntries.slice(0, DEFAULT_SHOW) : tagEntries;
			renderTags(initialTags);

			// 展开 / 收起按钮（桌面端折叠时）
			if (collapsed) {
				const moreBtn = tagSec.createEl("button", {
					cls: "vc-repo-tag-more",
					text: `展开全部 ${tagEntries.length} 个标签 ▾`,
				});
				let expanded = false;
				moreBtn.addEventListener("click", () => {
					if (!expanded) {
						renderTags(tagEntries.slice(DEFAULT_SHOW));
						moreBtn.textContent = "收起 ▴";
						expanded = true;
					} else {
						// 移除折叠后追加的标签行
						Array.from(tagSec.querySelectorAll(".vc-repo-tag-row"))
							.slice(DEFAULT_SHOW)
							.forEach((el) => el.remove());
						moreBtn.textContent = `展开全部 ${tagEntries.length} 个标签 ▾`;
						expanded = false;
					}
				});
			}
		}

		return body;
	}

	/** 仓库笔记分析：阅读状态分布（未读 / 在读 / 已读 三张计数卡）。点击下钻对应笔记列表。
	 * 「在读」卡附「X 篇超期」角标：在读且今天已越过「计划日期」的篇数。 */
	private buildReadingStatusDist(): HTMLElement {
		const wrap = document.createElement("div");
		wrap.className = "vc-rs-wrap";
		const groups: Record<"未读" | "在读" | "已读", TFile[]> = { 未读: [], 在读: [], 已读: [] };
		let readingOverdue = 0;
		for (const f of this.app.vault.getMarkdownFiles()) {
			// 与 getReadingStatus 同口径：frontmatter 无「阅读状态」时静默归入「未读」
			const status = getReadingStatus(this.app, f);
			groups[status].push(f);
			if (status === "在读") {
				const plan = this.app.metadataCache.getFileCache(f)?.frontmatter?.[READING_PLAN_FIELD];
				if (isOverdue(plan)) readingOverdue++;
			}
		}
		const rows = wrap.createDiv({ cls: "vc-rs-cards" });
		const defs: ["未读" | "在读" | "已读", string][] = [
			["未读", "is-unread"],
			["在读", "is-reading"],
			["已读", "is-done"],
		];
		for (const [label, cls] of defs) {
			const files = groups[label];
			const card = rows.createDiv({ cls: `vc-rs-card ${cls}` + (files.length ? " is-clickable" : "") });
			card.createDiv({ cls: "vc-rs-num", text: String(files.length) });
			card.createDiv({ cls: "vc-rs-label", text: label });
			if (label === "在读" && readingOverdue > 0) {
				card.createDiv({ cls: "vc-rs-overdue", text: `${readingOverdue} 篇超期` });
			}
			if (files.length) {
				const extra = label === "在读" && readingOverdue > 0 ? `，其中 ${readingOverdue} 篇已超期` : "";
				card.title = `点击查看「${label}」的 ${files.length} 篇笔记${extra}`;
				card.addEventListener("click", () =>
					this.openFileListModal(`阅读状态：${label}（${files.length} 篇）`, files, "file"),
				);
			}
		}
		return wrap;
	}

	/**
	 * 仓库笔记分析：评分分布（1–6 六张计数卡）。
	 * 评分取自 frontmatter「评分」（0–6，0 / 缺省 = 未评分，不计入）；小数向下取整
	 *（6.5→6、5.5→5），超过 6 的极端值归入 6。点击下钻对应评分笔记列表。
	 */
	private buildRatingDist(): HTMLElement {
		const wrap = document.createElement("div");
		wrap.className = "vc-rate-wrap";
		const buckets: TFile[][] = [1, 2, 3, 4, 5, 6].map(() => []);
		for (const f of this.app.vault.getMarkdownFiles()) {
			const raw = this.app.metadataCache.getFileCache(f)?.frontmatter?.["评分"];
			if (typeof raw !== "number" || !isFinite(raw)) continue;
			const score = Math.min(6, Math.floor(raw)); // 小数向下取整；>6 归入 6
			if (score < 1) continue; // 0 = 未评分
			buckets[score - 1].push(f);
		}
		const rows = wrap.createDiv({ cls: "vc-rate-cards" });
		for (let i = 0; i < 6; i++) {
			const score = i + 1;
			const files = buckets[i];
			const card = rows.createDiv({
				cls: `vc-rate-card vc-dist-${score}` + (files.length ? " is-clickable" : ""),
			});
			card.createDiv({ cls: "vc-rate-num", text: String(files.length) });
			card.createDiv({ cls: "vc-rate-label", text: `${score} 分` });
			if (files.length) {
				card.title = `点击查看 ${score} 分笔记（${files.length} 篇）`;
				card.addEventListener("click", () =>
					this.openFileListModal(`评分 ${score} 分（${files.length} 篇）`, files, "file"),
				);
			}
		}
		wrap.createDiv({ cls: "vc-rate-hint vc-muted", text: "小数向下取整（6.5→6、5.5→5）；未评分（0 / 缺省）不计入" });
		return wrap;
	}

	/**
	 * 仓库笔记分析：阅读进度分布（0% / 部分 / 100% 三档）。
	 * 进度取自 frontmatter「阅读进度」（0–100，整数）；仅统计含该字段的笔记（未纳入阅读追踪的不计）。点击下钻。
	 */
	private buildReadingProgressDist(): HTMLElement {
		const wrap = document.createElement("div");
		wrap.className = "vc-prog-wrap";
		const buckets: { label: string; title: string; files: TFile[]; cls: string }[] = [
			{ label: "0%", title: "未开始（0%）", files: [], cls: "is-zero" },
			{ label: "部分", title: "部分进度（1–99%）", files: [], cls: "is-part" },
			{ label: "100%", title: "已完成（100%）", files: [], cls: "is-done" },
		];
		let tracked = 0;
		for (const f of this.app.vault.getMarkdownFiles()) {
			const raw = this.app.metadataCache.getFileCache(f)?.frontmatter?.["阅读进度"];
			if (typeof raw !== "number" || !isFinite(raw)) continue; // 未纳入阅读追踪 → 不计入
			tracked++;
			if (raw <= 0) buckets[0].files.push(f);
			else if (raw >= 100) buckets[2].files.push(f);
			else buckets[1].files.push(f);
		}
		const rows = wrap.createDiv({ cls: "vc-prog-cards" });
		for (const b of buckets) {
			const card = rows.createDiv({
				cls: `vc-prog-card ${b.cls}` + (b.files.length ? " is-clickable" : ""),
			});
			card.createDiv({ cls: "vc-prog-num", text: String(b.files.length) });
			card.createDiv({ cls: "vc-prog-label", text: b.label });
			if (b.files.length) {
				card.title = `点击查看「${b.title}」的 ${b.files.length} 篇笔记`;
				card.addEventListener("click", () =>
					this.openFileListModal(`阅读进度 ${b.title}（${b.files.length} 篇）`, b.files, "file"),
				);
			}
		}
		wrap.createDiv({ cls: "vc-prog-hint vc-muted", text: `仅统计含「阅读进度」字段的笔记（${tracked} 篇）` });
		return wrap;
	}

	// ==================== A·本地命令栏 ====================
	/** 顶栏常驻「指挥中心」动作栏：记录版本 / 收缩缓存 / 生成月报 / 重新检测（均为本地动作，无 git）。 */
	/** R-A：库健康散点图。横轴=最后改动距今，纵轴=记录到的版本数；空心点=未记录。 */
	private buildIdleScatterCard(files: HotColdFile[]): HTMLElement | null {
		const points = files
			.map((f) => {
				const tf = this.app.vault.getAbstractFileByPath(f.path);
				if (!(tf instanceof TFile)) return null;
				return {
					path: f.path,
					name: f.name,
					x: Math.max(0, (Date.now() - tf.stat.mtime) / 86_400_000),
					y: f.changeCount,
					unrecorded: f.changeCount === 0,
				};
			})
			.filter((p): p is NonNullable<typeof p> => p !== null);
		if (points.length === 0) return null;

		const NS = "http://www.w3.org/2000/svg";
		const W = 600;
		const H = 180;
		const PAD = 28;
		const maxX = Math.max(180, ...points.map((p) => p.x));
		const maxY = Math.max(10, ...points.map((p) => p.y));
		const svg = document.createElementNS(NS, "svg");
		svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
		svg.style.setProperty("width", "100%", "important");
		svg.style.setProperty("height", "180px", "important");
		for (const [x1, y1, x2, y2] of [
			[PAD, H - PAD, W - PAD, H - PAD],
			[PAD, PAD, PAD, H - PAD],
		]) {
			const line = document.createElementNS(NS, "line");
			line.setAttribute("x1", String(x1));
			line.setAttribute("y1", String(y1));
			line.setAttribute("x2", String(x2));
			line.setAttribute("y2", String(y2));
			line.setAttribute("stroke", "var(--background-modifier-border)");
			svg.appendChild(line);
		}
		for (const p of points) {
			const c = document.createElementNS(NS, "circle");
			c.setAttribute("cx", String(PAD + (Math.min(p.x, maxX) / maxX) * (W - 2 * PAD)));
			c.setAttribute("cy", String(H - PAD - (Math.min(p.y, maxY) / maxY) * (H - 2 * PAD)));
			c.setAttribute("r", p.unrecorded ? "3" : "2.5");
			c.setAttribute("fill", p.unrecorded ? "none" : "var(--vc-moss)");
			c.setAttribute("stroke", p.unrecorded ? "var(--vc-amber)" : "none");
			c.setAttribute("stroke-width", p.unrecorded ? "1" : "0");
			c.setAttribute("aria-label", `${p.name} · ${Math.floor(p.x)} 天前 · ${p.y} 版本`);
			c.addEventListener("click", () => {
				const file = this.app.vault.getAbstractFileByPath(p.path);
				if (file instanceof TFile) this.app.workspace.getLeaf(false).openFile(file);
			});
			svg.appendChild(c);
		}
		const wrap = document.createElement("div");
		wrap.appendChild(svg);
		const note = document.createElement("div");
		note.className = "vc-hc-note";
		note.textContent =
			`横轴：最后改动距今（天，显示范围 0–${Math.round(maxX)}） · ` +
			`纵轴：记录到的版本数（0–${maxY}） · 空心点：未记录（版本数 0，可能是新文件或长期未改）`;
		wrap.appendChild(note);
		return buildCard({ icon: "compass", title: "库健康 · 文件冷区", content: wrap, cls: "vc-card-noclip" });
	}

	/** R-A：归档一个冷文件。底层复用 applyOrganize，写 audit-log 且可被「撤销整理」还原。 */
	private async archiveColdFile(f: HotColdFile): Promise<boolean> {
		const file = this.app.vault.getAbstractFileByPath(f.path);
		if (!(file instanceof TFile)) {
			new Notice("文件已不存在");
			return false;
		}
		const folder = (this.plugin.settings.coldArchiveFolder || "归档").trim();
		if (f.path.startsWith(folder.replace(/^\/+/, "") + "/")) {
			new Notice("该文件已在归档区");
			return false;
		}
		const ok = await confirmAction(
			this.app,
			`确定把《${f.name}》移到「${folder}」？\n可用「撤销整理」一键还原。`,
			{ title: "归档冷文件", confirmText: "归档", cancelText: "取消" },
		);
		if (!ok) return false;
		try {
			const rec = await archiveToColdStorage(
				this.app,
				file,
				folder,
				`冷文件归档：${f.name}`,
			);
			if (rec.failed.length > 0) {
				new Notice("归档失败：" + rec.failed[0].error);
				return false;
			}
			this.plugin.lastOrganizeRecord = rec;
			new Notice(`已归档 → ${folder}（可运行「撤销整理」还原）`);
			this.plugin.store.refresh();
			return true;
		} catch (e) {
			new Notice("归档失败：" + (e instanceof Error ? e.message : String(e)));
			return false;
		}
	}

	private buildCommandBar(): HTMLElement {
		const bar = document.createElement("div");
		bar.className = "vc-cmdbar";

		const mkBtn = (
			label: string,
			icon: string,
			onClick: () => Promise<void> | void,
		) => {
			const b = bar.createEl("button", { cls: "vc-cmd-btn" });
			setIcon(b, icon);
			b.createSpan({ text: " " + label });
			b.addEventListener("click", async () => {
				b.setAttribute("disabled", "true");
				try {
					await onClick();
				} finally {
					b.removeAttribute("disabled");
				}
			});
			return b;
		};

		mkBtn("记录版本（本地快照）", "camera", async () => {
			const n = await this.plugin.recordCheckpoint();
			this.plugin.store.refresh();
			new Notice(`仓库仪表盘：已记录 ${n} 个文件的新版本`);
		});
		const shrinkBtn = mkBtn("收缩缓存", "trash-2", async () => {
			// 高危：会删除孤立快照与冗余基线，先二次确认，避免误清历史
			if (
				!(await confirmAction(
					this.app,
					"清理本地缓存？\n\n将删除不再被引用的孤立快照，并回收「从未改动」文件的冗余基线。\n说明：有编辑历史的文件快照不受影响；之后可能需要重新扫描建立基线。",
					{ confirmText: "收缩缓存", cancelText: "取消" },
				))
			)
				return;
			const removed = await this.plugin.pruneCache();
			const base = this.plugin.snapshot
				? await this.plugin.snapshot.pruneRedundantBaselines()
				: { files: 0, bytes: 0 };
			this.plugin.store.refresh();
			new Notice(
				`仓库仪表盘：已清理 ${removed} 个孤立快照，回收 ${base.files} 个冗余基线（约 ${formatBytes(base.bytes)}）`,
			);
		});
		shrinkBtn.title = "清理孤立快照与冗余基线以释放空间（有编辑历史的文件不受影响，但删除后需重新扫描建立基线）";
		shrinkBtn.addClass("vc-cmd-danger");
		mkBtn("生成月报", "file-text", async () => {
			if (!this.src) {
				new Notice("仓库仪表盘：后端不可用，无法生成月报");
				return;
			}
			await exportMonthMarkdown(
				this.src,
				this.plugin.store.getState(),
				this.app,
				this.plugin.settings.exportDir,
			);
		});
		mkBtn("重新检测", "scan-search", async () => {
			this.suspected = undefined;
			await this.runDetection();
		});
		return buildCard({ icon: "sliders-horizontal", title: "指挥中心 · 本地动作", content: bar });
	}

	// ==================== B·收件箱 ====================
	private get dismissedInbox(): string[] {
		return (
			this.plugin.settings.dismissedInbox ??
			(this.plugin.settings.dismissedInbox = [])
		);
	}
	private dismissKey(key: string): void {
		const arr = this.dismissedInbox;
		if (!arr.includes(key)) {
			arr.push(key);
			void this.plugin.saveSettings();
		}
		this.render();
	}

	private async buildInbox(args: {
		suspected: ChangelogEvent[];
		massDels: ReturnType<typeof detectMassDeletions>;
		cache: { totalBytes: number; indexBytes: number; blobBytes: number; blobCount: number } | null;
		goalPct: number;
		goalWord: number;
		netWords: number;
		entries: DayEntry[];
		monthAll: FileChange[];
		todayISO: string;
	}): Promise<HTMLElement> {
		const st = this.plugin.settings;
		// 两个阈值改为可配（原来写死在函数体里，大库里 5MB 一直报且没法关）
		const RECORD_STALE_DAYS = (st?.attentionStaleRecordDays as number | undefined) ?? 7;
		const CACHE_WARN_BYTES = ((st?.attentionCacheMb as number | undefined) ?? 5) * 1024 * 1024;
		const dismissed = new Set(this.dismissedInbox);

		type InboxItem = {
			key: string;
			icon: string;
			title: string;
			desc: string;
			actLabel: string;
			onAct: () => void | Promise<void>;
		};
		const items: InboxItem[] = [];

		// 1. 疑似重组
		if (args.suspected.length > 0 && !dismissed.has("suspect")) {
			items.push({
				key: "suspect",
				icon: "shuffle",
				title: `疑似重组 / 拆分 ${args.suspected.length} 处`,
				desc: "自动检测发现内容高度相似的文档，可能发生了笔记重组，建议确认。",
				actLabel: "去查看",
				onAct: () => {
					const el = this.contentEl.querySelector(".vc-reorg");
					if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
					new Notice("请在下方『重组·合并·拆分』卡确认");
				},
			});
		}

		// 2. 久未记录版本
		const lastEntryDate = args.entries.reduce(
			(max, e) => (e.date > max ? e.date : max),
			"",
		);
		if (lastEntryDate) {
			const days = daysAgo(lastEntryDate, args.todayISO);
			if (days >= RECORD_STALE_DAYS && !dismissed.has("stale-record")) {
				items.push({
					key: "stale-record",
					icon: "clock",
					title: `已 ${days} 天未记录版本`,
					desc: "近期没有打过快照。点「记录版本」把当前全库状态固化，避免丢失可回溯点。",
					actLabel: "记录版本",
					onAct: async () => {
						const n = await this.plugin.recordCheckpoint();
						this.plugin.store.refresh();
						new Notice(`仓库仪表盘：已记录 ${n} 个文件的新版本`);
					},
				});
			}
		}

		// 3. 超大删除
		for (const m of args.massDels) {
			const key = `massdel:${m.path}:${args.todayISO}`;
			if (dismissed.has(key)) continue;
			items.push({
				key,
				icon: "trash-2",
				title: `《${(m.path.split("/").pop() ?? m.path).replace(/\.md$/i, "")}》疑似大删`,
				desc: `今日净减 ${fmtCount(m.lost)} 字，若非有意请查看版本历史或恢复快照。`,
				actLabel: "看历史",
				onAct: () => {
					if (this.src) {
						new FileHistoryModal(this.app, this.src, m.path, this.plugin.store).open();
					}
				},
			});
		}

		// 4. 月目标落后
		if (
			args.goalWord > 0 &&
			args.goalPct < 100 &&
			Number(args.todayISO.slice(8, 10)) >= 20 &&
			!dismissed.has("goal-lag")
		) {
			items.push({
				key: "goal-lag",
				icon: "target",
				title: `本月目标进度 ${args.goalPct}%`,
				desc: `距月底不远，字数目标还差 ${fmtCount(Math.max(0, args.goalWord - args.netWords))} 字。`,
				actLabel: "知道了",
				onAct: () => this.dismissKey("goal-lag"),
			});
		}

		// 5. 缓存过大
		if (
			args.cache &&
			args.cache.totalBytes > CACHE_WARN_BYTES &&
			!dismissed.has("cache-big")
		) {
			items.push({
				key: "cache-big",
				icon: "save",
				title: `本地缓存偏大（${formatBytes(args.cache.totalBytes)}）`,
				desc: "快照累积较多，点「收缩缓存」清理孤立快照以释放空间。",
			actLabel: "收缩缓存",
			onAct: async () => {
				if (
					!(await confirmAction(
						this.app,
						"清理本地缓存？\n\n将删除不再被引用的孤立快照，并回收「从未改动」文件的冗余基线。\n说明：有编辑历史的文件快照不受影响。",
						{ confirmText: "收缩缓存", cancelText: "取消" },
					))
				)
					return;
				const removed = await this.plugin.pruneCache();
				const base = this.plugin.snapshot
					? await this.plugin.snapshot.pruneRedundantBaselines()
					: { files: 0, bytes: 0 };
				this.plugin.store.refresh();
				new Notice(
					`仓库仪表盘：已清理 ${removed} 个孤立快照，回收 ${base.files} 个冗余基线（约 ${formatBytes(base.bytes)}）`,
				);
			},
			});
		}

		// 6. 陈旧文件（走共享缓存，避免首屏重复全库扫描）
		if (this.src?.getStaleNotes) {
			const threshold = (st?.staleThresholdDays as number | undefined) ?? 30;
			const res = await this.getStaleCached(threshold);
			if (res && res.notes.length > 0 && !dismissed.has("stale-notes")) {
					items.push({
						key: "stale-notes",
						icon: "snowflake",
						title: `${res.notes.length} 个笔记已 ${threshold} 天未改动`,
						desc: "可能存在长期未整理的笔记，点「查看」可逐一打开或归档。",
						actLabel: "查看",
						onAct: () => {
							if (this.src) {
								new StaleNotesModal(this.app, this.src, threshold).open();
							}
						},
					});
				}
			}

		// 7. 收件箱待分流（箱里有还没归档的笔记才出现；不想看可「忽略」）
		// 先判 dismissed 再扫描：被忽略时不产生 O(全库) 的开销。
		if (!dismissed.has("capture-inbox")) {
			try {
				const cfg = ensureCaptureSettings(this.plugin.settings);
				const root = normCaptureRoot(cfg.root);
				const pending = collectCaptureItems(this.app, root).filter(
					(i) => !cfg.dismissed.includes(i.file.path),
				).length;
				if (pending > 0) {
					items.push({
						key: "capture-inbox",
						icon: "download",
						title: `${pending} 篇笔记待分流`,
						desc: `收件箱里有 ${pending} 篇笔记还没归档，可预览分类建议或手动归位。`,
						actLabel: "去处理",
						onAct: async () => {
							// 收件箱已改为 TAB 主视图，不再停靠右侧栏（2026-09-28）
							await this.plugin
								.activateView(CAPTURE_INBOX_VIEW_TYPE)
								.catch(() => {});
						},
					});
				}
			} catch (e) {
			  /* 收件箱未就绪则跳过该条 */
			  swallow('views/changelog-dashboard-view:silent', e)
			}
		}

		// 8. R-A 冷文件：创建够久且从未被记录版本，可移进归档区（复用冷热数据的 30s 缓存）。
		if (!dismissed.has("cold-file")) {
			try {
				const hc = await this.ensureHotCold(this.src, args.monthAll);
				const zombies = (hc?.files ?? []).filter((f) => {
					if (f.changeCount > 0 || f.lastVersionDate) return false;
					const tf = this.app.vault.getAbstractFileByPath(f.path);
					return tf instanceof TFile && Date.now() - tf.stat.ctime >= 30 * 86_400_000;
				});
				if (zombies.length > 0) {
					const folder = (this.plugin.settings.coldArchiveFolder || "归档").trim();
					items.push({
						key: "cold-file",
						icon: "snowflake",
						title: `${zombies.length} 个文件长期未改动，可归档`,
						desc: `创建超过 30 天且从无版本记录。可逐条移进「${folder}」，随时用「撤销整理」还原。`,
						actLabel: "去看",
						onAct: () => {
							new HotColdFileModal(
								this.app,
								`可归档 · 长期未改动（${zombies.length}）`,
								zombies,
								(f) => this.archiveColdFile(f),
							).open();
						},
					});
				}
			} catch (e) {
				swallow("views/changelog-dashboard-view:cold-inbox", e);
			}
		}

		// 顶栏徽标回填：N = 当前活跃提醒数（已忽略的不算）；含超大删除时用 ⚠ 提示。
		if (this.inboxBadgeEl) {
			const critical = items.some((i) => i.key.startsWith("massdel:"));
			this.inboxBadgeEl.textContent =
				items.length === 0 ? "无待处理" : `${critical ? "! " : ""}待处理 ${items.length}`;
			this.inboxBadgeEl.title =
				items.length === 0
					? "本地提醒收件箱 · 暂无待处理"
					: `本地提醒收件箱 · ${items.length} 条${critical ? "（含超大删除）" : ""}`;
		}

		const wrap = document.createElement("div");
		wrap.className = "vc-inbox";
		if (items.length === 0) {
			// 空态不再套 buildCard：用统一空态组件的 compact 档，占一小块而非整张卡。
			// 若忽略过提醒，用组件自带的 action 给重置入口（不手搓裸类，过空态用法门禁）。
			const line = buildEmptyState({
				icon: "check-circle",
				text: "暂无待处理 · 一切正常",
				compact: true,
				...(this.dismissedInbox.length > 0
					? {
							action: {
								label: "重置已忽略提醒",
								onClick: () => this.resetDismissed(),
								primary: false,
							},
						}
					: {}),
			});
			line.classList.add("vc-inbox");
			return line;
		}
		for (const it of items) {
			const row = wrap.createDiv({ cls: "vc-inbox-item" });
			row.createSpan({ cls: "vc-inbox-ico" }); setEmojiIcon(row.lastElementChild as HTMLElement, it.icon);
			const mid = row.createDiv({ cls: "vc-inbox-mid" });
			mid.createDiv({ cls: "vc-inbox-title", text: it.title });
			mid.createDiv({ cls: "vc-inbox-desc", text: it.desc });
			const acts = row.createDiv({ cls: "vc-inbox-acts" });
			const actBtn = acts.createEl("button", { cls: "vc-inbox-act", text: it.actLabel });
			actBtn.addEventListener("click", async () => {
				actBtn.setAttribute("disabled", "true");
				try {
					await it.onAct();
				} catch (e) {
					new Notice("操作失败：" + (e instanceof Error ? e.message : String(e)));
				}
			});
			const ignoreBtn = acts.createEl("button", {
				cls: "vc-inbox-ignore",
				text: "忽略",
			});
			ignoreBtn.addEventListener("click", () => this.dismissKey(it.key));
		}
		const card = buildCard({
			icon: "download",
			title: `本地提醒收件箱（${items.length}）`,
			content: wrap,
		});
		if (this.dismissedInbox.length > 0) {
			const reset = document.createElement("button");
			reset.textContent = "重置已忽略";
			reset.style.setProperty("margin-left", "auto");
			reset.style.setProperty("padding", "3px 10px");
			reset.style.setProperty("border-radius", "var(--radius-s, 6px)", "important");
			reset.style.setProperty("border", "1px solid var(--background-modifier-border)", "important");
			reset.style.setProperty("background", "var(--background-secondary)", "important");
			reset.style.setProperty("color", "var(--text-normal)", "important");
			reset.style.setProperty("cursor", "pointer", "important");
			reset.addEventListener("click", () => this.resetDismissed());
			const head = card.querySelector(".vc-card-head");
			if (head) head.appendChild(reset);
		}
		return card;
	}

	/** 清空所有已忽略的本地提醒（重置后再次渲染即可重新出现）。 */
	private resetDismissed(): void {
		this.plugin.settings.dismissedInbox = [];
		void this.plugin.saveSettings();
		new Notice("已重置本地提醒忽略");
		this.render();
	}

	/** 放大月视图：弹窗以更大尺寸展示本月贡献日历，可点选某天下钻。 */
	private openMonthZoom(month: string, yearDays: Map<string, number>, selectedDay?: string): void {
		new MonthZoomModal(
			this.app,
			this.plugin,
			month,
			yearDays,
			selectedDay,
			(day) => this.plugin.store.setDayFilter(day),
		).open();
	}

	/**
	 * 同阈值共享一次全库陈旧扫描（30s 内复用）。
	 * 首屏「沉睡文档 / 陈旧提醒 / 陈旧卡」三处同阈值只扫一次，避免三倍磁盘 IO。
	 */
	private async getStaleCached(threshold: number): Promise<StaleResult | null> {
		if (!this.src?.getStaleNotes) return null;
		const hit = this.staleCacheBy.get(threshold);
		if (hit && Date.now() - hit.at <= 30_000) return hit.res;
		try {
			const res = await this.src.getStaleNotes(threshold);
			this.staleCacheBy.set(threshold, { res, at: Date.now() });
			return res;
		} catch (e) {
			logError("[仓库仪表盘] 陈旧笔记扫描失败", e instanceof Error ? e.message : String(e));
			return null;
		}
	}

	/** ②-d-1 陈旧笔记卡：笔记健康度领域（复用 getStaleNotes 后端）。 */
	private async buildStaleCard(): Promise<HTMLElement | null> {
		const threshold =
			(this.plugin.settings?.staleThresholdDays as number | undefined) ?? 30;
		// 同阈值共享一次全库扫描（首屏多处复用，见 getStaleCached）
		const res = await this.getStaleCached(threshold);
		if (!res) return null;
		const notes = res.notes.slice(0, 5);
		const body = document.createElement("div");
		body.className = "vc-stale-card";
		const summary = body.createDiv({ cls: "vc-stale-card-summary" });
		summary.createSpan({ cls: "vc-stale-card-big", text: String(res.notes.length) });
		summary.createSpan({ text: ` 篇超过 ${threshold} 天未改动` });
		if (notes.length) {
			const list = body.createDiv({ cls: "vc-stale-card-list" });
			for (const n of notes) {
				const row = list.createDiv({ cls: "vc-stale-card-row" });
				row.createDiv({ cls: "vc-stale-card-path", text: n.path });
				row.createDiv({ cls: "vc-stale-card-meta", text: `${n.daysSince} 天前` });
			}
		} else {
			body.createSpan({ cls: "vc-muted", text: "没有陈旧笔记，保持节奏。" });
		}
		const checkBtn = document.createElement("button");
		checkBtn.className = "vc-tool-btn";
		checkBtn.textContent = "检查全部";
		checkBtn.addEventListener("click", () => {
			if (!this.src) return;
			new StaleNotesModal(this.app, this.src, threshold).open();
		});
		return buildCard({
			icon: "network",
			title: "陈旧笔记",
			content: body,
			actions: [checkBtn],
		});
	}

	/** ②-d-1b 重复文件卡：复用 detectDuplicates 摘要，列出前几组并提供「检测全部」入口。
	 *  非阻塞：先立即返回「检测中…」占位卡，后台异步跑检测（分片让出主线程 + 超时降级），
	 *  完成后回填内容。避免 O(n²) 近似比较在文件多时冻结看板渲染。 */
	private async buildDuplicateCard(): Promise<HTMLElement> {
		const body = document.createElement("div");
		body.className = "vc-dup-card-body";

		// 开关行放在 body 之外的 wrap 里：fillDuplicateCard 每次重填结果会 empty() body，
		// 若开关也在 body 内会被一起清掉（含已勾选状态）。
		const wrap = document.createElement("div");
		wrap.className = "vc-dup-wrap";
		const toggleRow = wrap.createDiv({ cls: "vc-dup-toggle" });
		const label = toggleRow.createEl("label", { cls: "vc-dup-toggle-label" });
		const cb = label.createEl("input", { type: "checkbox" });
		cb.checked = this.dupIncludeDeleted;
		label.createSpan({ text: "纳入已删除笔记" });
		toggleRow.createSpan({
			cls: "vc-muted vc-dup-toggle-hint",
			text: "用快照历史比对已删除的笔记",
		});
		const rescan = (): void => {
			// 幽灵模式不走落盘缓存，但 30s 内存缓存也要清掉，否则切回来还是旧结果
			this.dupCache = null;
			this.dupCacheAt = 0;
			this.dupStats = null;
			body.empty();
			body.createDiv({ cls: "vc-dup-clean vc-muted", text: "正在扫描重复文件…" });
			void this.runDuplicateScan(body).catch(() => {
				body.empty();
				body.createDiv({
					cls: "vc-dup-clean vc-muted",
					text: "重复文件扫描失败，请稍后重试。",
				});
			});
		};
		cb.addEventListener("change", () => {
			this.dupIncludeDeleted = cb.checked;
			rescan();
		});
		wrap.appendChild(body);

		const startBtn = document.createElement("button");
		startBtn.className = "vc-tool-btn";
		startBtn.textContent = "开始检测";
		startBtn.addEventListener("click", () => rescan());

		const scanBtn = document.createElement("button");
		scanBtn.className = "vc-tool-btn";
		scanBtn.textContent = "检测全部";
		scanBtn.addEventListener("click", () => {
			new DuplicateFilesModal(this.app, {
				includeApproximate: this.plugin.settings.detectApproxDuplicates,
				similarityThreshold: this.plugin.settings.duplicateSimilarity,
				timeBudgetMs: this.plugin.settings.dupBucketBudgetMs,
				cacheEnabled: this.plugin.settings.dupCacheEnabled,
				includeDeleted: this.dupIncludeDeleted,
				history: this.src ?? undefined,
			}).open();
		});
		const card = buildCard({
			icon: "file-text",
			title: "重复文件",
			content: wrap,
			actions: [startBtn, scanBtn],
		});

		// 命中 30s 缓存则直接同步填，无需异步
		const now = Date.now();
		if (this.dupCache && now - this.dupCacheAt <= 30000) {
			this.fillDuplicateCard(body, this.dupCache);
			return card;
		}

		if (!this.plugin.settings.dupAutoScan) {
			body.empty();
			body.createDiv({
				cls: "vc-dup-clean vc-muted",
				text: "未开启自动扫描：命中缓存则显示结果，否则点「开始检测」再跑全库比对。",
			});
			return card;
		}

		// 仅设置开启时，才延后到首屏之后自动跑一次。
		body.empty();
		body.createDiv({ cls: "vc-dup-clean vc-muted", text: "正在扫描重复文件…" });
		window.setTimeout(() => {
			if (this.closed) return;
			void this.runDuplicateScan(body).catch(() => {
				body.empty();
				body.createDiv({
					cls: "vc-dup-clean vc-muted",
					text: "重复文件扫描失败，请稍后重试。",
				});
			});
		}, 400);
		return card;
	}

	/** 后台跑重复检测：带超时降级（近似比较超过预算则仅保留精确重复），完成后回填卡片。 */
	private async runDuplicateScan(body: HTMLElement): Promise<void> {
		const stats: DuplicateDetectStats = {
			historyAvailable: false,
			deletedTotal: 0,
			deletedScanned: 0,
			deletedUnreadable: 0,
		};
		const clusters = await detectDuplicates(this.app, {
			includeApproximate: this.plugin.settings.detectApproxDuplicates,
			similarityThreshold: this.plugin.settings.duplicateSimilarity,
			timeBudgetMs: this.plugin.settings.dupBucketBudgetMs,
			cacheEnabled: this.plugin.settings.dupCacheEnabled,
			cacheDir: this.plugin.settings.storageDir || ".repo-dashboard",
			includeDeleted: this.dupIncludeDeleted,
			history: this.src ?? undefined,
			stats,
		});
		this.dupCache = clusters;
		this.dupCacheAt = Date.now();
		this.dupStats = this.dupIncludeDeleted ? stats : null;
		this.fillDuplicateCard(body, clusters);
	}

	/** 把检测结果填进重复卡 body（不重建卡片，原地更新）。 */
	private fillDuplicateCard(body: HTMLElement, clusters: DuplicateCluster[]): void {
		body.empty();
		const s = summarizeDuplicates(clusters);
		if (clusters.length === 0) {
			body.createDiv({
				cls: "vc-dup-clean",
				text: "未检测到重复或高度相似的笔记",
			});
			return;
		}

		const sum = body.createDiv({ cls: "vc-dup-sum" });
		sum.createSpan({
			text: `${s.groups} 组 · ${s.files} 文件 · 约省 ${s.wastedWords} 字`,
			cls: "vc-dup-sum-text",
		});
		const sub = body.createDiv({ cls: "vc-dup-sub" });
		sub.createSpan({
			text: `精确 ${s.exactGroups} · 近似 ${s.approxGroups}`,
			cls: "vc-muted",
		});

		// 幽灵模式：如实告知历史覆盖情况。历史 blob 会被容量上限/保留策略回收，
		// 漏比是设计内的正常损耗，不提示会被误认为「检测漏了」。
		const st = this.dupStats;
		if (st) {
			const note = body.createDiv({ cls: "vc-dup-note vc-muted" });
			if (!st.historyAvailable) {
				note.textContent =
					"当前后端不支持历史枚举，已删除笔记未参与比对（仅快照后端可用）。";
			} else {
				const parts = [
					`已删除 ${st.deletedTotal} 篇 · 参与比对 ${st.deletedScanned} 篇`,
				];
				if (st.deletedUnreadable > 0) {
					parts.push(`${st.deletedUnreadable} 篇历史已回收、无法比对`);
				}
				note.textContent = parts.join(" · ");
			}
			note.title =
				"快照只保留有限历史：超出单文件 50 版 / 近期 90 天，或达到存储上限时，旧内容会被裁剪，这些已删除笔记就无法参与比对了。";
		}

		const list = body.createDiv({ cls: "vc-dup-mini-list" });
		for (const c of clusters.slice(0, 4)) {
			const row = list.createDiv({ cls: "vc-dup-mini-row" });
			row.createSpan({
				cls: c.exact
					? "vc-dup-badge-exact vc-dup-badge-sm"
					: "vc-dup-badge-approx vc-dup-badge-sm",
				text: c.exact ? "重复" : `≈${Math.round((c.similarity ?? 0) * 100)}%`,
			});
			// 幽灵项（已删除笔记）用 👻 标出，便于一眼看出哪几份是「历史里的」
			const names = c.items
				.map((it) => {
					const base = it.path.split("/").pop() ?? it.path;
					return it.ghost ? `${base}（已删除）` : base;
				})
				.join(" · ");
			row.createSpan({ cls: "vc-dup-mini-names", text: names });
		}
		if (clusters.length > 4) {
			list.createDiv({
				cls: "vc-dup-mini-more vc-muted",
				text: `还有 ${clusters.length - 4} 组…`,
			});
		}
	}

	/** ②-d-2 活跃文件夹卡：结构分布领域（本月按顶层文件夹聚合变动数）。 */
	private buildFolderActivityCard(changes: FileChange[]): HTMLElement {
		const counts = countBy(changes, (c) =>
			c.path.includes("/") ? c.path.split("/")[0] : "(根目录)",
		);
		const top = topEntries(counts, 6);
		const max = top.length ? top[0][1] : 1;
		const body = document.createElement("div");
		body.className = "vc-folder-act";
		if (!top.length) {
			body.createSpan({ cls: "vc-muted", text: "本月暂无文件夹变动" });
		}
		for (const [folder, count] of top) {
			const row = body.createDiv({ cls: "vc-folder-act-row" });
			row.createDiv({ cls: "vc-folder-act-label", text: folder });
			const barWrap = row.createDiv({ cls: "vc-folder-act-bar" });
			const bar = barWrap.createDiv({ cls: "vc-folder-act-fill" });
			bar.style.width = `${Math.max(4, (count / max) * 100)}%`;
			row.createDiv({ cls: "vc-folder-act-count", text: String(count) });
		}
		return buildCard({ icon: "folder-open", title: "活跃文件夹 Top", content: body });
	}

	/** ②-d-3 高产日榜卡：产出排行领域（本月按净字数排前 5 天）。 */
	private buildTopDaysCard(changes: FileChange[]): HTMLElement {
		const byDay = netByDay(changes);
		const top = topEntries(
			new Map(Array.from(byDay.entries()).filter(([, w]) => w > 0)),
			5,
		);
		const max = top.length ? top[0][1] : 1;
		const body = document.createElement("div");
		body.className = "vc-topdays";
		if (!top.length) {
			body.createSpan({ cls: "vc-muted", text: "本月暂无正净字数日" });
		}
		for (const [day, words] of top) {
			const row = body.createDiv({ cls: "vc-topdays-row" });
			row.createDiv({ cls: "vc-topdays-day", text: day.slice(5) });
			const barWrap = row.createDiv({ cls: "vc-topdays-bar" });
			const bar = barWrap.createDiv({ cls: "vc-topdays-fill" });
			bar.style.width = `${Math.max(4, (words / max) * 100)}%`;
			row.createDiv({
				cls: "vc-topdays-words vc-wd-plus",
				text: "+" + fmtCount(words),
			});
		}
		return buildCard({ icon: "trophy", title: "高产日榜（本月净字数）", content: body });
	}

	/** 变动幅度分布：本月变更按净字数幅度分 4 段（±300 字阈值），按文件数统计，移动端友好的文字+数字卡片。 */
	private buildMagnitudeDist(changes: FileChange[]): HTMLElement {
		const THRESH = 300;
		let bigUp = 0, smallUp = 0, smallDown = 0, bigDown = 0, flat = 0;
		for (const c of changes) {
			const n = c.netWords ?? 0;
			if (n > THRESH) bigUp++;
			else if (n > 0) smallUp++;
			else if (n < -THRESH) bigDown++;
			else if (n < 0) smallDown++;
			else flat++;
		}
		const total = changes.length || 1;
		const cells: { label: string; num: number; tone: string }[] = [
			{ label: "大幅新增（≥+300 字）", num: bigUp, tone: "up-big" },
			{ label: "小幅新增（0~+300 字）", num: smallUp, tone: "up-small" },
			{ label: "小幅减少（-300~0 字）", num: smallDown, tone: "down-small" },
			{ label: "大幅减少（≤-300 字）", num: bigDown, tone: "down-big" },
		];
		const wrap = document.createElement("div");
		wrap.className = "vc-mag-grid";
		for (const c of cells) {
			const card = wrap.createDiv({ cls: `vc-mag-card vc-mag-${c.tone}` });
			card.createSpan({ cls: "vc-mag-num", text: String(c.num) });
			card.createSpan({ cls: "vc-mag-label", text: c.label });
			const pct = Math.round((c.num / total) * 100);
			card.createSpan({ cls: "vc-mag-pct", text: `占 ${pct}%` });
		}
		if (flat > 0) {
			wrap.createDiv({ cls: "vc-mag-flat", text: `净变化≈0：${flat} 个文件` });
		}
		return wrap;
	}

	private async buildTrend(month: string): Promise<HTMLElement> {
		const wrap = document.createElement("div");
		wrap.className = "vc-trend";

		const months: string[] = [];
		for (let i = 5; i >= 0; i--) months.push(shiftMonth(month, -i));

		const bars = wrap.createDiv({ cls: "vc-trend-bars" });
		let max = 1;
		const totals: Record<string, number> = {};
		for (const m of months) {
			const entries = await this.cachedMonthEntries(m);
			const t = entries.reduce((s, e) => s + e.totalChanges, 0);
			totals[m] = t;
			max = Math.max(max, t);
		}
		for (const m of months) {
			const t = totals[m];
			const col = bars.createDiv({ cls: "vc-trend-col" });
			// 月份标签放最顶（横排时便于对齐），文件数值在柱上方外部
			const label = col.createDiv({ cls: "vc-trend-label" });
			label.textContent = m.slice(5);
			col.createDiv({ cls: "vc-trend-val", text: String(t) });
			const track = col.createDiv({ cls: "vc-trend-track" });
			const bar = track.createDiv({ cls: "vc-trend-bar" });
			bar.style.height = `${Math.round((t / max) * 100)}%`;
			bar.title = `${m}：${t} 个变更 · 点击切换此月`;
			if (m === month) bar.classList.add("is-current");
			bar.addEventListener("click", () => {
				this.contextualHint = undefined;
				this.plugin.store.setMonth(m);
			});
		}
		return wrap;
	}

	/**
	 * 点变更记录：文件在 → 打开；不在 → 退到版本历史。
	 * ⚠️ 判定改用**精确路径**（getAbstractFileByPath），不用 getFirstLinkpathDest：
	 * 后者是链接解析，`.md` 后缀/同名不同目录时会解析到别的文件，甚至给「已删文件」
	 * 匹配到一个无关笔记（2026-10-27 用户报 BH-22）。
	 */
	private openFileOrHistory(path: string): void {
		const file = this.app.vault.getAbstractFileByPath(normalizePath(path));
		if (file instanceof TFile) {
			void this.app.workspace.getLeaf(false).openFile(file);
		} else {
			new FileHistoryModal(this.app, this.src!, path, this.plugin.store).open();
		}
	}
}

/** 文件/标签列表模态框：点击统计卡片后弹出，显示对应文件列表，支持打开。 */
class FileListModal extends ModalShell {
	constructor(
		app: App,
		private title: string,
		private items: (TFile | string)[],
		private mode: "file" | "tag",
	) {
		super(app);
	}

	/** 每页渲染条数（避免超大 vault 一次性渲染上千 DOM 节点卡顿）。 */
	private static readonly PAGE_SIZE = 100;
	private page = 0;
	private listEl!: HTMLElement;
	private pagerEl!: HTMLElement;

	onOpen(): void {
		const contentEl = this.buildShell(this.title, "list");
		contentEl.addClass("vc-file-list-modal");
		contentEl.createSpan({ cls: "vc-flm-count", text: `共 ${this.items.length} 项` });

		this.listEl = contentEl.createDiv({ cls: "vc-flm-list" });
		this.pagerEl = contentEl.createDiv({ cls: "vc-flm-pager" });

		this.renderPage();

		if (this.mode === "file") {
			const copyBtn = document.createElement("button");
			copyBtn.textContent = "复制路径列表";
			copyBtn.addEventListener("click", () => {
				const paths = (this.items as TFile[]).map((f) => f.path).join("\n");
				navigator.clipboard.writeText(paths);
				new Notice(`已复制 ${this.items.length} 个路径`);
			});
			this.footEl.appendChild(copyBtn);
		}
	}

	/** 分批渲染当前页（每次仅构建 PAGE_SIZE 个行，防止长列表卡顿）。 */
	private renderPage(): void {
		this.listEl.empty();
		const total = this.items.length;
		const pages = Math.max(1, Math.ceil(total / FileListModal.PAGE_SIZE));
		this.page = Math.min(this.page, pages - 1);
		const start = this.page * FileListModal.PAGE_SIZE;
		const end = Math.min(start + FileListModal.PAGE_SIZE, total);

		for (let i = start; i < end; i++) {
			const item = this.items[i];
			const row = this.listEl.createDiv({ cls: "vc-flm-row" });

			if (this.mode === "file") {
				const f = item as TFile;
				const icon = row.createSpan({ cls: "vc-flm-icon" });
				setIcon(icon, "file-text");
				const name = row.createSpan({
					cls: "vc-flm-name vc-clickable",
					text: f.name,
				});
				name.title = f.path;
				name.addEventListener("click", () => {
					this.app.workspace.getLeaf(false).openFile(f);
				});
				row.createSpan({
					cls: "vc-flm-meta",
					text: `${(f.stat.size / 1024).toFixed(1)} KB`,
				});
			} else {
				// tag 模式
				const tag = item as string;
				const icon = row.createSpan({ cls: "vc-flm-icon" });
				setIcon(icon, "hash");
				row.createSpan({ cls: "vc-flm-name", text: tag, attr: { style: "color: var(--interactive-accent)" } });
			}
		}

		this.renderPager(pages);
	}

	/** 渲染分页控件（上一页 / 页码 / 下一页）。 */
	private renderPager(pages: number): void {
		this.pagerEl.empty();
		if (pages <= 1) return;

		const prev = document.createElement("button");
		prev.textContent = "上一页";
		prev.disabled = this.page <= 0;
		prev.addEventListener("click", () => {
			if (this.page > 0) {
				this.page--;
				this.renderPage();
			}
		});

		const label = document.createElement("span");
		label.textContent = `第 ${this.page + 1} / ${pages} 页`;
		label.style.setProperty("align-self", "center");
		label.style.setProperty("opacity", "0.75", "important");
		label.style.setProperty("padding", "0 8px");

		const next = document.createElement("button");
		next.textContent = "下一页";
		next.disabled = this.page >= pages - 1;
		next.addEventListener("click", () => {
			if (this.page < pages - 1) {
				this.page++;
				this.renderPage();
			}
		});

		this.pagerEl.appendChild(prev);
		this.pagerEl.appendChild(label);
		this.pagerEl.appendChild(next);
	}

	onClose(): void {
		this.contentEl.empty();
		this.contentEl.removeClass("vc-file-list-modal");
	}
}

/** 贡献日历放大弹窗：统一 ModalShell 标题栏，主体放放大的贡献日历。替代裸 new Modal。 */
class MonthZoomModal extends ModalShell {
	constructor(
		app: App,
		private plugin: VaultChangelog,
		private month: string,
		private yearDays: Map<string, number>,
		private selectedDay: string | undefined,
		private onPick: (day: string) => void,
	) {
		super(app);
	}

	onOpen(): void {
		const contentEl = this.buildShell(`${monthLabel(this.month)} · 贡献日历（放大）`, "calendar-range");
		contentEl.addClass("vc-contrib-zoom");
		contentEl.appendChild(
			buildContribCalendar(
				this.yearDays,
				(day) => {
					this.onPick(day);
					this.close();
				},
				this.selectedDay,
				{ focusMonth: this.month, cellSize: 28, palette: this.plugin.settings.heatColorMode },
			),
		);
	}
}

/** 文件夹变动下钻模态框：点击写作画像「主题漂移」占比条后弹出，列出该文件夹本月变动。 */
class FolderChangesModal extends ModalShell {
	constructor(
		app: App,
		private folder: string,
		private month: string,
		private changes: FileChange[],
	) {
		super(app);
	}

	onOpen(): void {
		const contentEl = this.buildShell(`${this.folder} · ${this.month} 变动`, "folder");
		contentEl.addClass("vc-folder-changes-modal");

		contentEl.createDiv({
			cls: "vc-fcm-sub",
			text: `共 ${this.changes.length} 个文件变动`,
		});

		if (this.changes.length === 0) {
			contentEl.appendChild(
				buildEmptyState({ icon: "folder-open", text: "本月该文件夹无变动记录", sub: "这个文件夹本月没有改动；切换月份或选其它文件夹看。" }),
			);
			return;
		}

		const list = contentEl.createDiv({ cls: "vc-fcm-list" });
		// 按变动时间倒序
		const sorted = [...this.changes].sort((a, b) =>
			(b.timestamp || "").localeCompare(a.timestamp || ""),
		);
		for (const c of sorted) {
			const row = list.createDiv({ cls: "vc-fcm-row" });
			const name = c.path.split("/").pop() ?? c.path;
			const statusIcon =
				c.status === "added" ? "新增" : c.status === "deleted" ? "删除" : "修改";
			row.createSpan({ cls: "vc-fcm-status", text: statusIcon });
			const info = row.createDiv({ cls: "vc-fcm-info" });
			info.createDiv({ cls: "vc-fcm-name", text: name });
			const meta = info.createDiv({ cls: "vc-fcm-meta" });
			meta.textContent = `${c.path} · ${fmtCount(c.netWords ?? 0)} 字 · ${(
				c.timestamp || ""
			).slice(0, 10)}`;
			row.addEventListener("click", () => {
				const f = this.app.vault.getAbstractFileByPath(c.path);
				if (f instanceof TFile) {
					this.app.workspace.getLeaf(false).openFile(f);
					this.close();
				} else {
					new Notice(`文件不存在或已删除：${c.path}`);
				}
			});
		}
	}

	onClose(): void {
		this.contentEl.empty();
		this.contentEl.removeClass("vc-folder-changes-modal");
	}
}