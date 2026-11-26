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
import {
	buildCrossMatrix,
	computePulse,
	countBlockers,
	type HubCrossMatrix,
	type HubFileRow,
	type HubTaskLane,
} from "../core/hub-stats";
import { getReadingStatus } from "../reading-status";
import { swallow } from "../core/swallow";

const HIGHLIGHT_PLUGIN_ID = "obsidian-highlight-blocks";
const OUTLINE_PLUGIN_ID = "heading-duplicate-detector";
const CMD_PREFIX = "vault-changelog:";

export interface HubContext {
	app: App;
	plugin: any;
	/** 任务中心已收集的 items（复用，不重复扫描） */
	items: Array<{ kind?: string; done?: boolean; overdue?: boolean }>;
}

interface HighlightData {
	installed: boolean;
	inbox: number;
	/** null = 读不到（显示 —），0 与 null 必须区分 */
	dueReview: number | null;
	openQuestions: number;
	blockCountByFile: Map<string, number>;
}

/**
 * 统计缓存：任务中心每次重绘（筛选、折叠、勾选）都会重建整个 DOM，
 * 不缓存就等于「每敲一个字重扫一遍全库」。60s 内复用，手动刷新可强制重算。
 */
let statCache: { at: number; matrix: HubCrossMatrix; highlight: HighlightData } | null = null;
const STAT_TTL = 60_000;

function pluginOf(app: App, id: string): any {
	// app 在单测的极简 mock 里可能为 undefined；中枢是"锦上添花"，拿不到就当未安装
	return (app as any)?.plugins?.plugins?.[id] ?? null;
}

function readVaultLane(items: HubContext["items"]): HubTaskLane["vault"] {
	const live = items.filter((i) => !i.done);
	const count = (kind: string) => live.filter((i) => i.kind === kind).length;
	return {
		todo: count("todo"),
		overdueReading: live.filter((i) => i.kind === "reading" && i.overdue).length,
		inbox: count("capture"),
		planDue: count("plan"),
	};
}

function readOutline(app: App): HubTaskLane["outline"] {
	const p = pluginOf(app, OUTLINE_PLUGIN_ID);
	if (!p?.taskManager?.getStats) return { installed: false, pending: 0 };
	try {
		const stats = p.taskManager.getStats();
		return { installed: true, pending: Number(stats?.pending ?? 0) || 0 };
	} catch {
		return { installed: true, pending: 0 };
	}
}

async function readHighlight(app: App): Promise<HighlightData> {
	const plugin = pluginOf(app, HIGHLIGHT_PLUGIN_ID);
	const out: HighlightData = {
		installed: !!plugin,
		inbox: 0,
		dueReview: null,
		openQuestions: 0,
		blockCountByFile: new Map(),
	};
	if (!plugin) return out;

	const blocks: any[] = Array.isArray(plugin.blocks) ? plugin.blocks : [];
	for (const b of blocks) {
		const fp = b?.filePath;
		if (typeof fp === "string") out.blockCountByFile.set(fp, (out.blockCountByFile.get(fp) ?? 0) + 1);
		// 待消化：显式状态优先；老库没有 cardStatus 时按主题名兜底
		const theme = b?.theme;
		if (b?.cardStatus === "inbox" || (!b?.cardStatus && (theme === "收件箱" || theme === "未分类"))) out.inbox++;
		// 问题台：只有 solveState === 'open'（或未设置）才算未解
		if (b?.isQuestion && (b?.solveState ?? "open") === "open") out.openQuestions++;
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

async function buildMatrix(app: App, blockCountByFile: Map<string, number>): Promise<HubCrossMatrix> {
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
	const pulseEl = body.createDiv({ cls: "vc-hub-pulse" });
	const lanesEl = body.createDiv({ cls: "vc-hub-lanes" });
	const matrixEl = body.createDiv({ cls: "vc-hub-matrix" });
	const toolsEl = body.createDiv({ cls: "vc-hub-tools" });

	// 本插件泳道：直接复用任务中心已收集的 items（不重复扫描全库）
	const lane: HubTaskLane = {
		vault: readVaultLane(ctx.items),
		outline: readOutline(ctx.app),
		highlight: { installed: !!pluginOf(ctx.app, HIGHLIGHT_PLUGIN_ID), inbox: 0, dueReview: 0, openQuestions: 0 },
	};
	let matrix: HubCrossMatrix | null = statCache?.matrix ?? null;
	let highlight: HighlightData | null = statCache?.highlight ?? null;
	if (highlight) {
		lane.highlight = {
			installed: highlight.installed,
			inbox: highlight.inbox,
			dueReview: highlight.dueReview ?? 0,
			openQuestions: highlight.openQuestions,
		};
	}
	let expanded = ctx.plugin?.settings?.hubOverviewExpanded === true;
	let started = false;
	let busy = false;

	const updateSummary = (): void => {
		const pulse = computePulse(lane, matrix ?? EMPTY_MATRIX, 0);
		const parts = [`待办 ${pulse.todoTotal}`];
		if (matrix) {
			parts.push(`未读 ${pulse.unread} 篇`);
			parts.push(`有块未读 ${pulse.unreadWithBlock}`);
		}
		const blockers = countBlockers(lane);
		if (blockers > 0) parts.push(`阻塞 ${blockers}`);
		if (!matrix && expanded) parts.push("统计中…");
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
		const pulse = computePulse(lane, matrix ?? EMPTY_MATRIX, 0);
		const blockers = countBlockers(lane);
		pulseCard(String(pulse.todoTotal), "待办总数", "三插件合计");
		pulseCard(String(pulse.unread), "未读笔记", `共 ${matrix?.total ?? "—"} 篇`);
		pulseCard(String(pulse.unreadWithBlock), "有块未读", "摘了没读");
		pulseCard(String(blockers), "阻塞项", "逾期 / 到期复习", blockers > 0);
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
			lane.highlight = { installed: !!pluginOf(ctx.app, HIGHLIGHT_PLUGIN_ID), inbox: 0, dueReview: 0, openQuestions: 0 };
		}
		renderPulse();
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
					dueReview: hl.dueReview ?? 0,
					openQuestions: hl.openQuestions,
				};
				const mx = await buildMatrix(ctx.app, hl.blockCountByFile);
				matrix = mx;
				statCache = { at: Date.now(), matrix: mx, highlight: hl };
			} catch (e) {
				// 统计失败就保持 0 / —，不让中枢把任务中心带崩；失败必须留痕
				swallow("ui/hub-overview:refresh", e);
			}
			busy = false;
			// 视图已重绘 / 关闭：别往游离节点里写，也别继续占着 DOM
			if (!root.isConnected) return;
			renderPulse();
			renderLanes();
			renderMatrix();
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
