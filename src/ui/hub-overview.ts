/**
 * 三插件中枢 · 概览区（2026-11-26）
 * ------------------------------------------------------------------
 * 插在任务中心顶部：脉搏卡 / 三插件任务泳道 / 阅读×高亮块矩阵 / 快捷工具格。
 *
 * 四条硬约束：
 *  1. 跨插件只读：不调用另外两个插件的写接口；
 *  2. 重活异步：矩阵要遍历全库，先渲染骨架、算完再填，不阻塞下方待办列表；
 *  3. 未安装不报错：对应卡显示「未安装」，其余正常；
 *  4. 默认收起：中枢信息量大，展开才占地方，收起时只留一行摘要，待办列表仍在首屏。
 */
import { App, setIcon } from "obsidian";
import { isPluginEnabled } from "../core/plugin-links";
import {
	buildActionItems,
	buildDataCenter,
	curationQuality,
	buildHealthRows,
	buildQuickActions,
	buildTrendRows,
	buildCrossMatrix,
	computePulse,
	countBlockers,
	filterSnoozedItems,
	parseSnoozed,
	snoozeStorageKey,
	type HubCrossMatrix,
	type HubFileRow,
	type HubHealthInput,
	type HubPriorityItem,
	type HubTaskLane,
	type HubTrendInput,
} from "../core/hub-stats";
import { getReadingStatus } from "../reading-status";
import { swallow } from "../core/swallow";
import { dateKey, monthKey } from "../utils/date";
import { gatherWeekTrendData } from "./change-trend";
import { searchCacheSizeBytes } from "../core/search-cache-store";
import { loadProgressHistory, saveTodaySnapshot } from "../core/hub-progress-store";
import { buildProgressTrend, makeTodayPoint, type ProgressTrend } from "../core/hub-progress-trend";
import { buildHubProgressChart } from "./hub-progress-chart";
import type { FileChange } from "../models";

const HIGHLIGHT_PLUGIN_ID = "obsidian-highlight-blocks";
const OUTLINE_PLUGIN_ID = "heading-duplicate-detector";
const CMD_PREFIX = "vault-changelog:";

export interface HubContext {
	app: App;
	plugin: any;
	/** 任务中心已收集的 items（复用，不重复扫描） */
	items: Array<{ kind?: string; done?: boolean; overdue?: boolean }>;
}

export interface HighlightData {
	installed: boolean;
	inbox: number;
	/** null = 读不到（显示 —），0 与 null 必须区分 */
	dueReview: number | null;
	openQuestions: number;
	blockCountByFile: Map<string, number>;
	/** 最近 7 天新增摘录数（旧→今天）；未装/未就绪为空数组，不是 7 个 0 */
	excerpts7d: number[];
}

/**
 * 统计缓存：任务中心每次重绘（筛选、折叠、勾选）都会重建整个 DOM，
 * 不缓存就等于「每敲一个字重扫一遍全库」。60s 内复用，手动刷新可强制重算。
 */
interface HubStatCache {
	at: number;
	matrix: HubCrossMatrix;
	highlight: HighlightData;
	/** VC-R2-B：缓存体积字节（取不到 null）与本周/上周变动文件数 */
	cacheBytes: number | null;
	trendFiles: [number, number] | null;
	/** VC-R10：高亮块总数（从已有 blockCountByFile 求和，零新增 IO） */
	blockTotal: number | null;
}
let statCache: HubStatCache | null = null;
const STAT_TTL = 60_000;
/** 整理进度趋势：异步加载快照后填充，renderProgress 只读它渲染折线图 */
let progressTrendCache: ProgressTrend | null = null;
/** 今日已写过快照的日期（同一天只写一次，避免每次刷新都 IO） */
let snapshotWrittenDay = "";
/** 整理进度卡片的聚焦口径（点卡片切换；再点一次取消） */
type ProgressFocus = "read" | "readBlock" | "unreadBlock" | null;
let progressFocus: ProgressFocus = null;

/** 取最近两月变动（覆盖最近两个自然周），复用插件只读 API；失败返回 null 不伪造。 */
async function readTrendFiles(ctx: HubContext, todayStr: string): Promise<[number, number] | null> {
	const api = (ctx.plugin as any)?.getApi?.();
	if (!api?.getFileChanges) return null;
	try {
		const now = new Date(todayStr + "T00:00:00");
		const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
		const [cur, old] = await Promise.all([
			Promise.resolve(api.getFileChanges({ month: monthKey(now) }) as FileChange[] | undefined),
			Promise.resolve(api.getFileChanges({ month: monthKey(prev) }) as FileChange[] | undefined),
		]);
		const changes = [...(Array.isArray(old) ? old : []), ...(Array.isArray(cur) ? cur : [])];
		if (changes.length === 0) return null;
		const t = gatherWeekTrendData(changes, todayStr);
		return [t.thisWeekFiles, t.lastWeekFiles];
	} catch (e) {
		swallow("ui/hub-overview:read-trend", e);
		return null;
	}
}

function pluginOf(app: App, id: string): any {
	// app 在单测的极简 mock 里可能为 undefined；中枢是"锦上添花"，拿不到就当未安装
	return (app as any)?.plugins?.plugins?.[id] ?? null;
}

export function readVaultLane(items: HubContext["items"]): HubTaskLane["vault"] {
	const live = items.filter((i) => !i.done);
	const count = (kind: string) => live.filter((i) => i.kind === kind).length;
	return {
		todo: count("todo"),
		overdueReading: live.filter((i) => i.kind === "reading" && i.overdue).length,
		overdueTodo: live.filter((i) => i.kind === "todo" && i.overdue).length,
		inbox: count("capture"),
		planDue: count("plan"),
	};
}

export function readOutline(app: App): HubTaskLane["outline"] {
	const p = pluginOf(app, OUTLINE_PLUGIN_ID);
	if (!p?.taskManager?.getStats) return { installed: false, pending: 0 };
	try {
		const stats = p.taskManager.getStats();
		return { installed: true, pending: Number(stats?.pending ?? 0) || 0 };
	} catch {
		return { installed: true, pending: 0 };
	}
}

/**
 * 高亮块覆盖到的文件集合（P1-2）。
 * 只读 `plugin.blocks`，不碰磁盘；插件未装返回 null（调用方据此隐藏筛选，而不是把全部判成「无块」）。
 */
export function readBlockFileSet(app: App): Set<string> | null {
	const plugin = pluginOf(app, HIGHLIGHT_PLUGIN_ID);
	if (!plugin) return null;
	const blocks: any[] = Array.isArray(plugin.blocks) ? plugin.blocks : [];
	const set = new Set<string>();
	for (const b of blocks) {
		const fp = b?.filePath;
		if (typeof fp === "string" && fp) set.add(fp);
	}
	return set;
}

/**
 * 把用户送到记忆森林的对应视图（P1-1）。
 * 优先用 02 的 `openCrossView()`；老版本没有这个方法就退回命令 id。
 * 失败只记日志，不能让首页点击变成报错。
 */
export function openHighlightCross(app: App, kind: "inbox" | "review" | "questions"): void {
	const plugin = pluginOf(app, HIGHLIGHT_PLUGIN_ID);
	if (!plugin) return;
	if (typeof plugin.openCrossView === "function") {
		try {
			void plugin.openCrossView(kind);
			return;
		} catch (e) {
			swallow("ui/hub-overview:open-cross-view", e);
		}
	}
	const command = kind === "review" ? "memory-eco-open" : "field-manor-open";
	try {
		(app as any).commands?.executeCommandById?.(`${HIGHLIGHT_PLUGIN_ID}:${command}`);
	} catch (e) {
		swallow("ui/hub-overview:open-cross-command", e);
	}
}

/** 调 02 门面：坏插件不能把首页拖垮，异常一律降级为走旧路径 */
function safeCrossStats(plugin: any): {
	inbox?: number;
	dueReview?: number | null;
	openQuestions?: number;
	excerpts7d?: number[];
} | null {
	try {
		const s = plugin.getCrossStats();
		return s && typeof s === "object" ? s : null;
	} catch (e) {
		swallow("ui/hub-overview:cross-stats", e);
		return null;
	}
}

export async function readHighlight(app: App): Promise<HighlightData> {
	const plugin = pluginOf(app, HIGHLIGHT_PLUGIN_ID);
	const out: HighlightData = {
		installed: !!plugin,
		inbox: 0,
		dueReview: null,
		openQuestions: 0,
		blockCountByFile: new Map(),
		excerpts7d: [],
	};
	if (!plugin) return out;

	const blocks: any[] = Array.isArray(plugin.blocks) ? plugin.blocks : [];
	for (const b of blocks) {
		const fp = b?.filePath;
		if (typeof fp === "string") out.blockCountByFile.set(fp, (out.blockCountByFile.get(fp) ?? 0) + 1);
	}

	// 首选 02 的只读门面（P0）：待消化 / 今日复习 / 未解问题的规则由 02 自己维护，
	// 这边不再抄一遍，避免两份规则慢慢漂移。门面不在时才走下面的旧路径。
	const facade = typeof plugin.getCrossStats === "function" ? safeCrossStats(plugin) : null;
	if (facade) {
		out.inbox = Number(facade.inbox) || 0;
		out.openQuestions = Number(facade.openQuestions) || 0;
		out.dueReview = typeof facade.dueReview === "number" ? facade.dueReview : null;
		out.excerpts7d = Array.isArray(facade.excerpts7d) && facade.excerpts7d.length === 7
			? facade.excerpts7d.map((n) => Number(n) || 0)
			: [];
		return out;
	}

	for (const b of blocks) {
		// 待消化：显式状态优先；老库没有 cardStatus 时按主题名兜底
		const theme = b?.theme;
		if (b?.cardStatus === "inbox" || (!b?.cardStatus && (theme === "收件箱" || theme === "未分类"))) out.inbox++;
		// 问题台：只有 solveState === 'open'（或未设置）才算未解
		if (b?.isQuestion && (b?.solveState ?? "open") === "open") out.openQuestions++;
	}

	// 近 7 天摘录（旧路径自己数；门面存在时上面已经给了）
	{
		const DAY = 24 * 60 * 60 * 1000;
		const d = new Date();
		const startOfToday = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
		const arr = new Array<number>(7).fill(0);
		for (const b of blocks) {
			let ts = Number(b?.createdAt);
			if (!ts || !Number.isFinite(ts)) continue;
			if (ts < 1e12) ts *= 1000; // 秒级时间戳归一
			const idx = Math.floor((ts - (startOfToday - 6 * DAY)) / DAY);
			if (idx >= 0 && idx < 7) arr[idx]++;
		}
		out.excerpts7d = arr;
	}

	// 待复习：跨插件只读 analytics-data.json（格式多路径兜底，读不到保持 null）
	try {
		const path = `${app.vault.configDir}/plugins/${HIGHLIGHT_PLUGIN_ID}/analytics-data.json`;
		if (await app.vault.adapter.exists(path)) {
			const raw = JSON.parse(await app.vault.adapter.read(path)) as any;
			const meta = raw?.["highlight-blocks-analytics"]?.memoryMeta ?? raw?.memoryMeta ?? {};
			const now = Date.now();
			let due = 0;
			for (const id of Object.keys(meta)) {
				const m = meta[id];
				if (!m || typeof m !== "object") continue;
				if (!(m.reviewCount > 0) || !(m.nextReview > 0) || m.nextReview > now) continue;
				if (m.frozenLevel === "bottom" || m.frozenLevel === "leech-suspended") continue;
				due++;
			}
			out.dueReview = due;
		}
	} catch (e) {
		// 读不到就显示 —，不假装 0；但要留痕，否则永远不知道跨插件格式变了
		swallow("ui/hub-overview:read-analytics", e);
	}
	return out;
}

export async function buildMatrix(app: App, blockCountByFile: Map<string, number>): Promise<HubCrossMatrix> {
	const rows: HubFileRow[] = [];
	for (const f of app.vault.getMarkdownFiles()) {
		rows.push({
			path: f.path,
			read: getReadingStatus(app, f) === "已读",
			blockCount: blockCountByFile.get(f.path) ?? 0,
		});
	}
	return buildCrossMatrix(rows);
}

function fmt(n: number | null): string {
	return n === null ? "—" : String(n);
}

const EMPTY_MATRIX: HubCrossMatrix = buildCrossMatrix([]);

export function renderHubOverview(parent: HTMLElement, ctx: HubContext): void {
	const root = parent.createDiv({ cls: "vc-hub" });
	const head = root.createDiv({ cls: "vc-hub-head" });
	head.createDiv({ cls: "vc-hub-title", text: "全局中枢" });
	/** 收起态也留信息：一行摘要（待办总数 / 未读 / 阻塞），不是空壳 */
	const summary = head.createDiv({ cls: "vc-hub-sub" });
	head.createDiv({ cls: "vc-hub-gap" });

	const toggle = head.createEl("button", { cls: "vc-hub-toggle" });
	const refresh = head.createEl("button", {
		cls: "vc-hub-refresh",
		attr: { "aria-label": "刷新中枢数据" },
	});
	setIcon(refresh, "refresh-cw");
	refresh.title = "重新统计";

	const body = root.createDiv({ cls: "vc-hub-body" });
	// 2026-11-30 决策面板化：脉搏 → 今日行动 → 整理进度 → 阻塞 → 数据。
	// 用户「从后台管理系统到决策面板」——把「下一步做什么」提到数据之前，不再让数字平铺淹没行动。
	const pulseEl = body.createDiv({ cls: "vc-hub-pulse" });
	const actionsEl = body.createDiv({ cls: "vc-hub-actions" });
	const progressEl = body.createDiv({ cls: "vc-hub-progress" });
	const blockersEl = body.createDiv({ cls: "vc-hub-blockers-slot" });
	const dataEl = body.createDiv({ cls: "vc-hub-data" });
	const healthEl = body.createDiv({ cls: "vc-hub-health" });
	const trendEl = body.createDiv({ cls: "vc-hub-trend" });
	const quickEl = body.createDiv({ cls: "vc-hub-quick" });
	const lanesEl = body.createDiv({ cls: "vc-hub-lanes" });
	const matrixEl = body.createDiv({ cls: "vc-hub-matrix" });
	const toolsEl = body.createDiv({ cls: "vc-hub-tools" });

	// 本插件泳道：直接复用任务中心已收集的 items（不重复扫描全库）
	const lane: HubTaskLane = {
		vault: readVaultLane(ctx.items),
		outline: readOutline(ctx.app),
		highlight: { installed: isPluginEnabled(ctx.app, HIGHLIGHT_PLUGIN_ID), inbox: 0, dueReview: null, openQuestions: 0 },
	};
	let matrix: HubCrossMatrix | null = statCache?.matrix ?? null;
	let highlight: HighlightData | null = statCache?.highlight ?? null;
	if (highlight) {
		lane.highlight = {
			installed: highlight.installed,
			inbox: highlight.inbox,
			dueReview: highlight.dueReview,
			openQuestions: highlight.openQuestions,
		};
	}
	let expanded = ctx.plugin?.settings?.hubOverviewExpanded === true;
	let started = false;
	let busy = false;
	// 稍后键按天滚动：次日自然恢复，不需要额外清理任务。
	const snoozeKey = snoozeStorageKey(dateKey(new Date()));
	const readSnoozed = (): Set<string> => {
		try {
			return parseSnoozed(typeof window !== "undefined" ? window.localStorage.getItem(snoozeKey) : null);
		} catch {
			return new Set();
		}
	};
	let snoozed = readSnoozed();
	let cacheBytes: number | null = statCache?.cacheBytes ?? null;
	let trendFiles: [number, number] | null = statCache?.trendFiles ?? null;
	let blockTotal: number | null = statCache?.blockTotal ?? null;

	const updateSummary = (): void => {
		// 2026-12-01 决策面板化：收起态只留「今天最该知道的两件事」。
		// 未读 / 有块未读 / 本周变动 / 整理质量 / 共 N 篇已下沉到整理进度与数据中心；
		// 一行塞 7 个数读起来像报错日志，盯 3 秒说不出重点。
		const pulse = computePulse(lane, matrix ?? EMPTY_MATRIX, trendFiles?.[0] ?? 0);
		const parts = [`待办 ${pulse.todoTotal}`];
		const blockers = countBlockers(lane);
		if (blockers > 0) parts.push(`阻塞 ${blockers}`);
		if (!matrix && expanded) parts.push("统计中…");
		// 中枢只留摘要，完整版（今日行动 / 三插件泳道 / 整理概况 / 本周脉络）在首页
		if (!expanded) parts.push("详细版在首页");
		summary.setText(parts.join(" · "));
	};

	const pulseCard = (value: string, label: string, hint: string, alert = false) => {
		const card = pulseEl.createDiv({ cls: "vc-hub-pulse-card" + (alert ? " is-alert" : "") });
		card.createDiv({ cls: "vc-hub-pulse-v", text: value });
		card.createDiv({ cls: "vc-hub-pulse-k", text: label });
		card.createDiv({ cls: "vc-hub-pulse-h", text: hint });
	};

	const renderPulse = () => {
		pulseEl.empty();
		const pulse = computePulse(lane, matrix ?? EMPTY_MATRIX, trendFiles?.[0] ?? 0);
		const blockers = countBlockers(lane);
		// 2026-11-30 决策面板化：只留「要行动」的 4 张，不再平铺 6 张数字。
		// 本周变动 / 整理质量 / 库内文件等概况已下沉到数据中心，避免与行动项抢焦点。
		// 2026-12-01：暖赭只给一个主角——阻塞。其余三张常规色，
		// 四处都是强调色＝没有强调，盯 3 秒要说得出「最重要的是哪件」。
		const unreadTotal = pulse.unread;
		const blockShare = unreadTotal > 0 ? Math.round(pulse.unreadWithBlock / unreadTotal * 100) : null;
		pulseCard(String(pulse.unreadWithBlock), "有块未读", blockShare === null ? "摘了没读 · 优先处理" : `未读中有块 ${blockShare}%`);
		pulseCard(String(blockers), "阻塞项", "逾期 / 到期复习", blockers > 0);
		pulseCard(fmt(highlight?.dueReview ?? null), "待复习", "高亮块到期");
		pulseCard(String(pulse.todoTotal), "待办总数", "三插件合计");
	};

	/**
	 * 2026-11-30 整理进度专区：把「整理质量 9%」一个孤立的数拆成三口径，
	 * 一眼看出整理全貌——整体已读占比 / 未读有块（摘了没读）/ 已读有块（消化过）。
	 * 全部从 HubCrossMatrix 派生，零新增取数；缺矩阵显示「—」不伪造 0。
	 */
	const renderProgress = () => {
		progressEl.empty();
		const m = matrix;
		if (!m) {
			progressEl.createDiv({ cls: "vc-hub-progress-head", text: "整理进度 · 统计中…" });
			return;
		}
		const readTotal = m.readWithBlock + m.readNoBlock;
		// 复用 curationQuality 保证「整体整理进度」与摘要/数据中心同口径，不另起算法
		const quality = curationQuality(m);
		const readRatio = quality ? Math.round((quality.readTotal / m.total) * 100) : 0;
		const head = progressEl.createDiv({ cls: "vc-hub-progress-head" });
		head.createSpan({ text: "整理进度" });
		head.createSpan({ cls: "vc-hub-progress-total", text: `已读 ${readRatio}% · 共 ${m.total} 篇` });
		const bar = progressEl.createDiv({ cls: "vc-hub-progress-bar" });
		const seg = (name: string, count: number, cls: string) => {
			if (count <= 0 || m.total <= 0) return;
			const s = bar.createDiv({ cls: `vc-hub-progress-seg ${cls}` });
			s.style.setProperty("--seg-pct", `${(count / m.total) * 100}%`); // 尺寸只在 CSS，JS 只传变量
			s.title = `${name}：${count} 篇（${Math.round(count / m.total * 100)}%）`;
		};
		seg("已读有高亮块", m.readWithBlock, "is-done");
		seg("已读无高亮块", m.readNoBlock, "is-readonly");
		seg("未读有高亮块", m.unreadWithBlock, "is-pending");

		// 2026-12-01：三个可交互数据卡片（点一下聚焦该口径，进度条只高亮对应段；再点取消）。
		const cards = progressEl.createDiv({ cls: "vc-hub-progress-cards" });
		const cardDefs: Array<{
			key: Exclude<ProgressFocus, null>; label: string; count: number;
			hint: string; segCls: string;
		}> = [
			{ key: "read", label: "已读", count: readTotal, hint: `占全库 ${readRatio}%`, segCls: "is-done" },
			{ key: "readBlock", label: "含高亮块已读", count: m.readWithBlock, hint: "摘过且消化过", segCls: "is-done" },
			{ key: "unreadBlock", label: "含高亮块未读", count: m.unreadWithBlock, hint: "摘了没读 · 优先", segCls: "is-pending" },
		];
		for (const d of cardDefs) {
			const c = cards.createDiv({ cls: "vc-hub-progress-card" + (progressFocus === d.key ? " is-focus" : "") });
			c.createDiv({ cls: "vc-hub-progress-card-v", text: String(d.count) });
			c.createDiv({ cls: "vc-hub-progress-card-k", text: d.label });
			c.createDiv({ cls: "vc-hub-progress-card-h", text: d.hint });
			c.setAttribute("role", "button");
			c.setAttribute("tabindex", "0");
			c.setAttribute("aria-pressed", String(progressFocus === d.key));
			c.setAttribute("title", `点击聚焦「${d.label}」；再点一次取消`);
			const toggle = () => {
				progressFocus = progressFocus === d.key ? null : d.key;
				renderProgress();
			};
			c.addEventListener("click", toggle);
			c.addEventListener("keydown", (e) => {
				if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); }
			});
		}
		if (progressFocus) bar.addClass("is-focused");
		for (const d of cardDefs) {
			if (progressFocus === d.key) {
				for (const s of Array.from(bar.children) as HTMLElement[]) {
					if (s.hasClass(d.segCls)) s.addClass("is-focus");
				}
			}
		}
		// 折线图：真实快照（实线）+ 按过往节奏的估计（虚线）+ 波动范围（区间带）
		const chartSlot = progressEl.createDiv({ cls: "vc-hub-trendline-slot" });
		if (progressTrendCache) {
			chartSlot.appendChild(buildHubProgressChart(progressTrendCache));
		} else {
			chartSlot.createDiv({ cls: "vc-hub-trendline-empty", text: "正在读取历史快照…" });
		}
	};

	/** 阻塞项独立成块：只有真逾期/真到期才出现；数字用 error 色，卡片不用红底。 */
	const renderBlockers = () => {
		blockersEl.empty();
		const blockers = countBlockers(lane);
		if (blockers <= 0) return;
		const card = blockersEl.createDiv({ cls: "vc-hub-blockers" });
		card.createDiv({ cls: "vc-hub-blockers-title", text: `阻塞 ${blockers}` });
		const row = (label: string, count: number | null) => {
			if (count === null || count <= 0) return;
			const r = card.createDiv({ cls: "vc-hub-blockers-row" });
			r.createSpan({ cls: "vc-hub-blockers-k", text: label });
			r.createSpan({ cls: "vc-hub-blockers-v", text: String(count) });
		};
		row("逾期阅读", lane.vault.overdueReading);
		row("逾期待办", lane.vault.overdueTodo ?? 0);
		row("待复习到期", lane.highlight.dueReview);
	};

	const laneCard = (title: string, icon: string, rows: Array<[string, string]>, action: [string, () => void] | null) => {
		const card = lanesEl.createDiv({ cls: "vc-hub-lane" });
		const h = card.createDiv({ cls: "vc-hub-lane-head" });
		const ic = h.createSpan({ cls: "vc-hub-lane-icon" });
		setIcon(ic, icon);
		h.createSpan({ cls: "vc-hub-lane-title", text: title });
		const bodyEl = card.createDiv({ cls: "vc-hub-lane-body" });
		for (const [k, v] of rows) {
			const row = bodyEl.createDiv({ cls: "vc-hub-lane-row" });
			row.createSpan({ cls: "vc-hub-lane-k", text: k });
			row.createSpan({ cls: "vc-hub-lane-v", text: v });
		}
		if (action) {
			const btn = card.createEl("button", { cls: "vc-hub-lane-action", text: action[0] });
			btn.addEventListener("click", action[1]);
		}
	};

	const openView = (type: string) => {
		void ctx.app.workspace.getLeaf("tab").setViewState({ type, active: true });
	};

	const runAction = (target: HubPriorityItem["target"]): void => {
		if (target.command) {
			void (ctx.app as any).commands?.executeCommandById?.(target.command);
			return;
		}
		if (target.type) {
			openView(target.type);
			return;
		}
		if (target.filePath) {
			void ctx.app.workspace.openLinkText(target.filePath, "", false);
		}
	};

	/** 今日行动清单：最多 7 条，每行「去做 / 稍后」；稍后只藏当天，次日自动恢复。 */
	const renderActions = () => {
		actionsEl.empty();
		actionsEl.createDiv({ cls: "vc-hub-actions-label", text: "今日行动清单" });
		const items = filterSnoozedItems(buildActionItems(lane), snoozed);
		// 2026-12-01 叙事文案：给数据一个落点，盯 3 秒能说出「最要紧的是哪件」。
		const narrative = actionsEl.createDiv({ cls: "vc-hub-actions-narrative" });
		narrative.textContent = items.length === 0
			? "今天没有需要优先处理的事项，保持节奏就好。"
			: `今天有 ${items.length} 件事等你处理，最要紧的是「${items[0].title}」。`;
		const list = actionsEl.createDiv({ cls: "vc-hub-action-list" });
		if (items.length === 0) {
			list.createDiv({ cls: "vc-hub-muted", text: "今天没有需要优先处理的事项" });
			return;
		}
		for (const item of items) {
			const row = list.createDiv({ cls: "vc-hub-action-row" });
			const text = row.createDiv({ cls: "vc-hub-action-text" });
			text.createSpan({ cls: "vc-hub-action-title", text: item.title });
			text.createSpan({ cls: "vc-hub-action-detail", text: item.detail });
			const go = row.createEl("button", { cls: "vc-hub-action-go", text: "去做" });
			go.title = `前往处理：${item.title}`;
			go.addEventListener("click", () => runAction(item.target));
			const later = row.createEl("button", { cls: "vc-hub-action-later", text: "稍后" });
			later.title = "今天先隐藏，明天自动恢复";
			later.addEventListener("click", () => {
				snoozed.add(item.id);
				try {
					if (typeof window !== "undefined") {
						window.localStorage.setItem(snoozeKey, JSON.stringify([...snoozed]));
					}
				} catch (e) {
					swallow("ui/hub-overview:snooze", e);
				}
				renderActions();
			});
		}
	};

	/** VC-R2-B ①：插件健康条。未安装照出行且不报错，缓存异常给清缓存入口。 */
	const renderHealth = () => {
		healthEl.empty();
		healthEl.createDiv({ cls: "vc-hub-health-label", text: "插件健康" });
		const rows = buildHealthRows({
			vault: { lastScan: statCache ? new Date(statCache.at).toLocaleString("zh-CN") : "—", cacheBytes },
			outline: { installed: lane.outline.installed, lastScan: "—" },
			highlight: { installed: lane.highlight.installed, lastScan: "—" },
		});
		const grid = healthEl.createDiv({ cls: "vc-hub-health-grid" });
		for (const row of rows) {
			const r = grid.createDiv({ cls: "vc-hub-health-row" + (row.abnormal ? " is-abnormal" : "") });
			r.createSpan({ cls: "vc-hub-health-name", text: row.name });
			r.createSpan({
				cls: "vc-hub-health-state" + (row.installed ? " is-on" : ""),
				text: row.installed ? "已启用" : "未安装",
			});
			r.createSpan({ cls: "vc-hub-health-scan", text: `扫描 ${row.lastScan}` });
			r.createSpan({ cls: "vc-hub-health-cache", text: row.cacheMb == null ? "缓存 —" : `缓存 ${row.cacheMb} MB` });
			if (!row.installed && row.id !== "vault") {
				const install = r.createEl("button", { cls: "vc-hub-health-act", text: "去安装" });
				install.title = "打开 Obsidian 社区插件市场";
				install.addEventListener("click", () => void (ctx.app as any).setting?.openTabById?.("community-plugins"));
			} else if (row.abnormal) {
				const clear = r.createEl("button", { cls: "vc-hub-health-act is-warn", text: "去清缓存" });
				clear.title = "清缓存需二次确认，不会自动删除";
				clear.addEventListener("click", () => void (ctx.app as any).commands?.executeCommandById?.("vault-changelog:index-health-check"));
			}
		}
	};

	/** VC-R2-B ②：本周 vs 上周趋势，只给方向 + 百分比，不画图。无数据显示 —。 */
	const renderTrend = () => {
		trendEl.empty();
		trendEl.createDiv({ cls: "vc-hub-trend-label", text: "本周 vs 上周" });
		const rows = buildTrendRows({ files: trendFiles, excerpts: null, done: null });
		const grid = trendEl.createDiv({ cls: "vc-hub-trend-grid" });
		for (const row of rows) {
			const cell = grid.createDiv({ cls: "vc-hub-trend-row" });
			cell.createSpan({ cls: "vc-hub-trend-k", text: row.label });
			cell.createSpan({ cls: "vc-hub-trend-v", text: row.thisWeek == null ? "—" : String(row.thisWeek) });
			const d = cell.createSpan({ cls: "vc-hub-trend-d is-" + row.delta.dir, text: row.delta.text });
			d.title = row.thisWeek == null || row.lastWeek == null
				? "暂无足够数据（需要两周数据）"
				: `上周 ${row.lastWeek} · 本周 ${row.thisWeek}`;
		}
	};

	/** VC-R2-B ③：卡脚高频三连，每张卡恰好 1 颗主按钮。 */
	const renderQuick = () => {
		quickEl.empty();
		quickEl.createDiv({ cls: "vc-hub-quick-label", text: "一键动作" });
		const grid = quickEl.createDiv({ cls: "vc-hub-quick-grid" });
		for (const a of buildQuickActions({ highlightInstalled: lane.highlight.installed })) {
			const unavailable = a.available === false;
			const b = grid.createEl("button", {
				cls: "vc-hub-quick-btn" + (unavailable ? " is-unavailable" : ""),
				text: unavailable ? "去安装" : a.label,
			});
			const ic = b.createSpan({ cls: "vc-hub-quick-icon" });
			setIcon(ic, a.icon);
			b.prepend(ic);
			b.title = unavailable
				? `${a.label} 需要高亮块插件，点此打开社区插件市场`
				: `执行：${a.label}`;
			b.addEventListener("click", () => {
				if (unavailable && a.installFallback) {
					void (ctx.app as any).setting?.openTabById?.("community-plugins");
					return;
				}
				void (ctx.app as any).commands?.executeCommandById?.(a.command);
			});
		}
	};

	/** VC-R10 数据中心：整体概况仪表盘（默认展开，移动端 2 列；零新增取数）。 */
	const renderDataCenter = () => {
		dataEl.empty();
		const head = dataEl.createDiv({ cls: "vc-hub-data-head" });
		head.createSpan({ cls: "vc-hub-data-title", text: "数据中心 · 整体概况" });
		const grid = dataEl.createDiv({ cls: "vc-hub-data-grid" });
		const metrics = buildDataCenter({
			matrix: matrix ?? null,
			blockTotal,
			dueReview: highlight?.dueReview ?? null,
			weekChanged: trendFiles?.[0] ?? null,
			cacheMb: cacheBytes == null ? null : Math.round(cacheBytes / 1024 / 1024),
		});
		for (const m of metrics) {
			const cell = grid.createDiv({ cls: "vc-hub-data-cell" });
			cell.setAttribute("data-key", m.key); // 2026-11-30：按指标语义淡染边框
			cell.createSpan({ cls: "vc-hub-data-v", text: m.value == null ? "—" : `${m.value}${m.unit}` });
			cell.createSpan({ cls: "vc-hub-data-k", text: m.label });
			cell.title = m.hint;
		}
	};

	const renderLanes = () => {
		lanesEl.empty();
		const v = lane.vault;
		laneCard("更好的仓库", "archive", [
			["笔记待办", String(v.todo)],
			["阅读逾期", String(v.overdueReading)],
			["收件箱待分流", String(v.inbox)],
			["阅读计划临期", String(v.planDue)],
		], null);

		const o = lane.outline;
		laneCard(
			"超级大纲",
			"git-branch",
			o.installed ? [["重复标题待办", String(o.pending)]] : [["状态", "未安装"]],
			o.installed ? ["去处理重复", () => openView("duplicate-task-board")] : null,
		);

		const hl = highlight;
		if (!hl) {
			laneCard("高亮块", "highlight", [["状态", "统计中…"]], null);
		} else if (!hl.installed) {
			laneCard("高亮块", "highlight", [["状态", "未安装"]], null);
		} else {
			laneCard("高亮块", "highlight", [
				["收件箱", String(hl.inbox)],
				["待复习", fmt(hl.dueReview)],
				["问题台未解", String(hl.openQuestions)],
			], ["去复习", () => void (ctx.app as any).commands.executeCommandById("obsidian-highlight-blocks:memory-eco-open")]);
		}
	};

	const renderMatrix = () => {
		matrixEl.empty();
		if (!matrix) {
			matrixEl.createDiv({ cls: "vc-hub-muted", text: "正在统计全库阅读 × 高亮块…" });
			return;
		}
		matrixEl.createDiv({ cls: "vc-hub-matrix-label", text: "阅读 × 高亮块" });
		const grid = matrixEl.createDiv({ cls: "vc-hub-matrix-grid" });
		const cell = (label: string, value: number, cls: string) => {
			const c = grid.createDiv({ cls: "vc-hub-matrix-cell " + cls });
			c.createDiv({ cls: "vc-hub-matrix-v", text: String(value) });
			c.createDiv({ cls: "vc-hub-matrix-k", text: label });
			c.setAttribute("role", "button");
			c.setAttribute("tabindex", "0");
			c.addEventListener("click", () => void ctx.plugin.activateView?.("vault-changelog-bookshelf"));
			c.addEventListener("keydown", (e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					void ctx.plugin.activateView?.("vault-changelog-bookshelf");
				}
			});
			c.title = "点击打开仓库书架";
		};
		cell("已读 · 有块", matrix.readWithBlock, "is-read");
		cell("已读 · 无块", matrix.readNoBlock, "is-read");
		cell("未读 · 有块", matrix.unreadWithBlock, "is-unread");
		cell("未读 · 无块", matrix.unreadNoBlock, "is-unread");
	};

	const renderTools = () => {
		toolsEl.empty();
		toolsEl.createDiv({ cls: "vc-hub-tools-label", text: "快捷入口" });
		const grid = toolsEl.createDiv({ cls: "vc-hub-tools-grid" });
		const tool = (label: string, icon: string, onClick: () => void) => {
			const b = grid.createEl("button", { cls: "vc-hub-tool" });
			const ic = b.createSpan({ cls: "vc-hub-tool-icon" });
			setIcon(ic, icon);
			b.createSpan({ text: label });
			b.addEventListener("click", onClick);
		};
		const cmd = (id: string) => () => void (ctx.app as any).commands.executeCommandById(CMD_PREFIX + id);
		tool("时间旅行", "history", cmd("open-time-travel"));
		tool("文件版本历史", "git-commit-horizontal", cmd("open-file-history"));
		tool("变动日志", "scroll-text", cmd("open-changelog-log"));
		tool("重复/相似文件", "copy", cmd("detect-duplicate-files"));
		tool("陈旧笔记", "clock", cmd("check-stale-notes"));
		tool("变动日报", "calendar-days", cmd("open-daily-report"));
		tool("变动旬报", "calendar-range", cmd("open-period-report"));
		tool("操作审计", "shield-check", cmd("open-audit-log"));
		tool("错误与运行日志", "alert-triangle", cmd("open-error-log"));
		tool("仓库仪表盘", "layout-grid", () => openView("vault-changelog-dashboard"));
	};

	/**
	 * 重算中枢数据。`clear` = 立刻清空旧值（手动刷新时的"正在统计"反馈）；
	 * 否则保留旧值在屏，算完直接换 —— 避免每次展开都闪一下 0。
	 */
	const refreshAll = (clear = false): void => {
		if (clear) statCache = null;
		if (busy) return;
		busy = true;
		if (clear || !matrix) {
			matrix = null;
			highlight = null;
			lane.highlight = { installed: isPluginEnabled(ctx.app, HIGHLIGHT_PLUGIN_ID), inbox: 0, dueReview: null, openQuestions: 0 };
		}
		renderPulse();
		renderActions();
		renderProgress();
		renderBlockers();
		renderDataCenter();
		renderHealth();
		renderTrend();
		renderQuick();
		renderLanes();
		renderMatrix();
		updateSummary();
		void (async () => {
			try {
				const hl = await readHighlight(ctx.app);
				highlight = hl;
				lane.highlight = {
					installed: hl.installed,
					inbox: hl.inbox,
					dueReview: hl.dueReview,
					openQuestions: hl.openQuestions,
				};
				const mx = await buildMatrix(ctx.app, hl.blockCountByFile);
				matrix = mx;
				// 整理进度趋势：读真实快照 → 写今日（每天一次）→ 生成趋势供折线图渲染。
				// 任何失败都不影响中枢其余部分；没有快照就只显示「正在记录」。
				try {
					const today = dateKey(new Date());
					const readTotal = mx.readWithBlock + mx.readNoBlock;
					const ratio = mx.total > 0 ? Math.round((readTotal / mx.total) * 100) : 0;
					const point = makeTodayPoint(ratio, readTotal, mx.total, today);
					let history = await loadProgressHistory(ctx.app);
					if (snapshotWrittenDay !== today) {
						const ok = await saveTodaySnapshot(ctx.app, point);
						if (ok) {
							snapshotWrittenDay = today;
							history = [...history.filter((p) => p.day !== today), point];
						}
					}
					progressTrendCache = buildProgressTrend(history, today);
				} catch (e) {
					swallow("ui/hub-overview:progress-trend", e);
				}
				// VC-R2-B：健康缓存体积与周趋势都走只读 API，失败保持 null（显示 —）
				const [cacheResult, trendResult] = await Promise.all([
					searchCacheSizeBytes(ctx.app.vault.adapter).catch((e) => {
						swallow("ui/hub-overview:cache-bytes", e);
						return null;
					}),
					readTrendFiles(ctx, dateKey(new Date())),
				]);
				cacheBytes = cacheResult;
				trendFiles = trendResult;
				// VC-R10：块总数从已有 blockCountByFile 求和，零新增 IO
				blockTotal = hl.installed ? [...hl.blockCountByFile.values()].reduce((a, b) => a + b, 0) : null;
				statCache = { at: Date.now(), matrix: mx, highlight: hl, cacheBytes, trendFiles, blockTotal };
			} catch (e) {
				// 统计失败就保持 0 / —，不让中枢把任务中心带崩；失败必须留痕
				swallow("ui/hub-overview:refresh", e);
			}
			busy = false;
			// 视图已重绘 / 关闭：别往游离节点里写，也别继续占着 DOM
			if (!root.isConnected) return;
			renderPulse();
			renderActions();
			renderProgress();
			renderBlockers();
			renderDataCenter();
			renderHealth();
			renderTrend();
			renderLanes();
			updateSummary();
		})();
	};

	/** 展开态切换：首次展开才启动重活，收起不动已算好的数据。 */
	const applyExpanded = (next: boolean, persist: boolean): void => {
		expanded = next;
		root.toggleClass("is-collapsed", !expanded);
		toggle.setText(expanded ? "收起" : "展开");
		toggle.setAttribute("aria-expanded", String(expanded));
		toggle.title = expanded
			? "收起中枢概览，把下面的待办露出来"
			: "展开中枢概览：脉搏 / 三插件泳道 / 阅读×高亮块";
		if (expanded && !started) {
			started = true;
			const stale = !statCache || Date.now() - statCache.at > STAT_TTL;
			refreshAll(stale);
		}
		updateSummary();
		if (persist && ctx.plugin?.settings) {
			ctx.plugin.settings.hubOverviewExpanded = expanded;
			void ctx.plugin.saveSettings?.();
		}
	};

	toggle.addEventListener("click", () => applyExpanded(!expanded, true));
	refresh.addEventListener("click", () => {
		if (!expanded) applyExpanded(true, true);
		else refreshAll(true);
	});

	renderTools();
	applyExpanded(expanded, false);
}
