/**
 * 三插件中枢 · 数据聚合（纯函数层）
 * ------------------------------------------------------------------
 * 只做计算，不读盘、不碰 DOM，便于单测与复用。
 * 取数（读 frontmatter / 读对方插件文件）放在视图层，失败时传 0，不让中枢崩。
 *
 * 设计约束（2026-11-26 方案）：
 *  - 跨插件只读：不调用另外两个插件的写接口；
 *  - 未安装 = installed:false，其余数字保持 0，不抛错；
 *  - 中枢只做「决策」：优先级清单最多 7 条，其余留给下方原待办列表。
 */

/** 一行文件的阅读状态 + 高亮块数（视图层负责填） */
export interface HubFileRow {
	path: string
	/** 阅读状态 === '已读' */
	read: boolean
	/** 该文件里的高亮块数量（按块锚点聚合） */
	blockCount: number
}

/** 阅读 × 高亮块 2×2 矩阵 */
export interface HubCrossMatrix {
	readWithBlock: number
	readNoBlock: number
	unreadWithBlock: number
	unreadNoBlock: number
	total: number
}

/** 三插件任务泳道 */
export interface HubTaskLane {
	vault: {
		/** 未完成的 `- [ ]` 待办条数 */
		todo: number
		/** 阅读逾期篇数 */
		overdueReading: number
		/** 收件箱待分流篇数 */
		inbox: number
		/** 阅读计划临期篇数 */
		planDue: number
		/** 逾期看板待办条数（老调用方可缺省） */
		overdueTodo?: number
	}
	outline: {
		installed: boolean
		/** 重复标题待办 pending 数 */
		pending: number
	}
	highlight: {
		installed: boolean
		/** 收件箱待消化块数 */
		inbox: number
		/** 今天到期需要复习的块数；null = 复习数据未就绪（显示 —，不是 0） */
		dueReview: number | null
		/** 问题台未解决数 */
		openQuestions: number
	}
}

export type HubPriorityKind =
	| 'todo-overdue'
	| 'overdue-reading'
	| 'todo-today'
	| 'review-due'
	/** 问题台里有问题没答案（2026-12-05 P1-3） */
	| 'question-open'
	| 'inbox'
	| 'dup-task'
	| 'todo-undated'

/** 优先级权重：越小越靠前（与「越该先做」一致） */
const PRIORITY_WEIGHT: Record<HubPriorityKind, number> = {
	// 用户口径：逾期阅读最先，其次逾期待办；VC-R2-A 起按此顺序。
	'overdue-reading': 0,
	'todo-overdue': 1,
	'todo-today': 2,
	'review-due': 3,
	// 未解问题紧跟复习：同属「记忆森林里今天能动的事」，但比收件箱更具体
	'question-open': 3.5,
	inbox: 4,
	'dup-task': 5,
	'todo-undated': 6,
}

export interface HubPriorityItem {
	/** 稳定去重键 */
	id: string
	kind: HubPriorityKind
	title: string
	/** 一句话补充（文件名 / 逾期天数 / 数量） */
	detail: string
	/** 点击后去哪：视图 type / 命令 id / 文件+行 */
	target: { type?: string; command?: string; filePath?: string; line?: number }
}

/** 四格之和必须等于 total；没有块的文件归到 noBlock */
export function buildCrossMatrix(rows: HubFileRow[]): HubCrossMatrix {
	let readWithBlock = 0
	let readNoBlock = 0
	let unreadWithBlock = 0
	let unreadNoBlock = 0
	for (const r of rows) {
		const hasBlock = r.blockCount > 0
		if (r.read) {
			if (hasBlock) readWithBlock++
			else readNoBlock++
		} else if (hasBlock) {
			unreadWithBlock++
		} else {
			unreadNoBlock++
		}
	}
	return {
		readWithBlock,
		readNoBlock,
		unreadWithBlock,
		unreadNoBlock,
		total: readWithBlock + readNoBlock + unreadWithBlock + unreadNoBlock,
	}
}

/**
 * 按「越该先做越靠前」排序并截断。
 * 同一 kind 内保持传入顺序（调用方已按日期/分数排好）。
 * 同 id 只保留第一条，避免同一待办出现两次。
 */
export function rankPriorityItems(items: HubPriorityItem[], limit = 7): HubPriorityItem[] {
	const seen = new Set<string>()
	const out: HubPriorityItem[] = []
	for (const it of items) {
		if (seen.has(it.id)) continue
		seen.add(it.id)
		out.push(it)
	}
	out.sort((a, b) => PRIORITY_WEIGHT[a.kind] - PRIORITY_WEIGHT[b.kind])
	return out.slice(0, Math.max(0, limit))
}

/** 顶部脉搏：待办总数、未读数、有块未读、本周变动 */
export interface HubPulse {
	todoTotal: number
	unread: number
	unreadWithBlock: number
	weekChanged: number
}

export function computePulse(lane: HubTaskLane, matrix: HubCrossMatrix, weekChanged: number): HubPulse {
	return {
		todoTotal:
			lane.vault.todo +
			lane.vault.overdueReading +
			lane.vault.inbox +
			lane.vault.planDue +
			lane.outline.pending +
			lane.highlight.inbox +
			(lane.highlight.dueReview ?? 0) +
			lane.highlight.openQuestions,
		unread: matrix.unreadWithBlock + matrix.unreadNoBlock,
		unreadWithBlock: matrix.unreadWithBlock,
		weekChanged: Math.max(0, weekChanged),
	}
}

/** 阻塞项：三类真逾期/真到期，用于决定是否显示独立提醒块 */
export function countBlockers(lane: HubTaskLane): number {
	return lane.vault.overdueReading + (lane.vault.overdueTodo ?? 0) + (lane.highlight.dueReview ?? 0)
}

/** 今日行动清单：七类候选按优先级排序，最多 7 条；视图层只负责跳转与稍后状态。 */
export function buildActionItems(lane: HubTaskLane): HubPriorityItem[] {
	const items: HubPriorityItem[] = []
	if (lane.vault.overdueReading > 0) {
		items.push({
			id: 'action-overdue-reading',
			kind: 'overdue-reading',
			title: '处理逾期阅读',
			detail: `${lane.vault.overdueReading} 篇`,
			target: { type: 'vault-changelog-bookshelf' },
		})
	}
	if ((lane.vault.overdueTodo ?? 0) > 0) {
		items.push({
			id: 'action-overdue-todo',
			kind: 'todo-overdue',
			title: '清理逾期看板待办',
			detail: `${lane.vault.overdueTodo} 条`,
			target: { type: 'vault-changelog-task-center' },
		})
	}
	if (lane.vault.planDue > 0) {
		items.push({
			id: 'action-plan-due',
			kind: 'todo-today',
			title: '处理到期看板待办',
			detail: `${lane.vault.planDue} 项`,
			target: { type: 'vault-changelog-task-center' },
		})
	}
	const dueReview = lane.highlight.dueReview ?? 0
	if (dueReview > 0) {
		items.push({
			id: 'action-review-due',
			kind: 'review-due',
			title: '完成到期复习',
			detail: `${dueReview} 块`,
			target: { command: 'obsidian-highlight-blocks:memory-eco-open' },
		})
	}
	if (lane.highlight.openQuestions > 0) {
		items.push({
			id: 'action-question-open',
			kind: 'question-open',
			title: '回答未解问题',
			detail: `${lane.highlight.openQuestions} 条`,
			target: { command: 'obsidian-highlight-blocks:field-manor-open' },
		})
	}
	const inbox = lane.vault.inbox + lane.highlight.inbox
	if (inbox > 0) {
		items.push({
			id: 'action-inbox',
			kind: 'inbox',
			title: '分流收件箱',
			detail: `${inbox} 项待分流（另有「待清理」区需单独处理）`,
			target: { type: 'vault-changelog-capture-inbox' },
		})
	}
	if (lane.outline.pending > 0) {
		items.push({
			id: 'action-dup-task',
			kind: 'dup-task',
			title: '处理重复标题',
			detail: `${lane.outline.pending} 条`,
			target: { type: 'duplicate-task-board' },
		})
	}
	if (lane.vault.todo > 0) {
		items.push({
			id: 'action-undated-todo',
			kind: 'todo-undated',
			title: '安排无日期待办',
			detail: `${lane.vault.todo} 条`,
			target: { type: 'vault-changelog-task-center' },
		})
	}
	return rankPriorityItems(items, 7)
}

/**
 * VC-R9 整理质量：已读文件里「有高亮块」的占比 —— 用来判断哪些已读笔记真正被消化过。
 * 复用 HubCrossMatrix 现成的 readWithBlock / readNoBlock，零新增取数。
 * 无已读文件时返回 null（UI 显示 —，不伪造 0%）。
 */
export interface CurationQuality {
	/** 0–100 整数百分比 */
	ratio: number;
	readWithBlock: number;
	readTotal: number;
	/** 一句话说明，可直接放卡片 hint */
	label: string;
}

export function curationQuality(matrix: HubCrossMatrix): CurationQuality | null {
	const readTotal = matrix.readWithBlock + matrix.readNoBlock;
	if (readTotal === 0) return null;
	const ratio = Math.round(matrix.readWithBlock / readTotal * 100);
	return {
		ratio,
		readWithBlock: matrix.readWithBlock,
		readTotal,
		label: `已读 ${readTotal} 篇 · ${matrix.readWithBlock} 篇有高亮块`,
	};
}

/**
 * VC-R10 数据中心：整体概况仪表盘（零新增 IO，全部从已有矩阵/块数派生）。
 * 只读：不读盘、不写文件。缺数据显示 null（UI 显示 —，不伪造 0）。
 */
export interface HubDataMetric {
	key: string;
	label: string;
	value: number | null;
	/** 展示后缀，如 "%" / "篇" / "块" */
	unit: string;
	/** 悬浮说明口径 */
	hint: string;
}

export interface HubDataCenterInput {
	matrix: HubCrossMatrix | null;
	blockTotal: number | null;
	/** 复习到期（异步缓存，读不到 null） */
	dueReview: number | null;
	/** 本周变动（异步缓存，读不到 null） */
	weekChanged: number | null;
	/** 缓存体积 MB（异步缓存，读不到 null） */
	cacheMb: number | null;
}

/** 五张仪表盘卡；阅读完成率 = 已读 / 总文件，整理质量复用 curationQuality。 */
export function buildDataCenter(input: HubDataCenterInput): HubDataMetric[] {
	const m = input.matrix;
	const readTotal = m ? m.readWithBlock + m.readNoBlock : 0;
	const readRatio = m && m.total > 0 ? Math.round(readTotal / m.total * 100) : null;
	const quality = m ? curationQuality(m) : null;
	return [
		{ key: "files", label: "库内文件", value: m?.total ?? null, unit: "篇", hint: "全库 Markdown 文件总数" },
		{ key: "blocks", label: "高亮块", value: input.blockTotal, unit: "块", hint: "高亮块插件全部块数（未安装显示 —）" },
		{ key: "read", label: "阅读完成率", value: readRatio, unit: "%", hint: "已读文件 / 全库文件" },
		{ key: "quality", label: "整理质量", value: quality?.ratio ?? null, unit: "%", hint: "已读文件中有高亮块的比例" },
		{ key: "review", label: "待复习", value: input.dueReview, unit: "块", hint: "高亮块插件到期复习数" },
	];
}

/** 稍后隐藏键按天滚动：次日自动恢复，不需要清缓存。 */
export function snoozeStorageKey(todayISO: string): string {
	return `vc-hub-snoozed-${todayISO}`
}

export function parseSnoozed(raw: string | null): Set<string> {
	if (!raw) return new Set()
	try {
		const parsed = JSON.parse(raw)
		return new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [])
	} catch {
		return new Set()
	}
}

export function filterSnoozedItems(items: HubPriorityItem[], snoozed: Set<string>): HubPriorityItem[] {
	return items.filter((item) => !snoozed.has(item.id))
}

/** 健康条：缓存超过该体积视为异常，给「去清缓存」入口。 */
export const HUB_CACHE_WARN_MB = 50;

export interface HubHealthRow {
	id: string;
	name: string;
	installed: boolean;
	/** 「最后扫描时间」展示串，取不到传 "—"；纯函数只透传，不读盘 */
	lastScan: string;
	/** 缓存体积 MB；取不到传 null（显示 —），不假装 0 */
	cacheMb: number | null;
	/** 已安装且缓存超阈值 */
	abnormal: boolean;
}

export interface HubHealthInput {
	vault: { lastScan: string; cacheBytes: number | null };
	outline: { installed: boolean; lastScan: string };
	highlight: { installed: boolean; lastScan: string };
}

/**
 * 三插件健康行：未安装照出行、installed:false，其余数字为空，绝不抛错。
 * 缓存体积只本插件能拿到，另两个插件传 null（读不到不伪造）。
 */
export function buildHealthRows(input: HubHealthInput): HubHealthRow[] {
	const mk = (id: string, name: string, installed: boolean, lastScan: string, cacheBytes: number | null): HubHealthRow => ({
		id,
		name,
		installed,
		lastScan: installed ? lastScan : "未安装",
		cacheMb: installed && cacheBytes != null ? Math.round((cacheBytes / 1024 / 1024) * 10) / 10 : null,
		abnormal: installed && cacheBytes != null && cacheBytes > HUB_CACHE_WARN_MB * 1024 * 1024,
	});
	return [
		mk("vault", "更好的仓库", true, input.vault.lastScan, input.vault.cacheBytes),
		mk("outline", "超级大纲", input.outline.installed, input.outline.lastScan, null),
		mk("highlight", "高亮块", input.highlight.installed, input.highlight.lastScan, null),
	];
}

/** 趋势方向：只给箭头 + 百分比，不画图；上周为 0 时不算百分比（避免除零/∞）。 */
export type HubTrendDir = "up" | "down" | "flat";

export interface HubTrendDelta {
	dir: HubTrendDir;
	/** 百分比整数；上周为 0 时 null */
	pct: number | null;
	/** 展示文本：如 "+25%" / "-10%" / "上周为 0" */
	text: string;
}

export function trendDelta(thisWeek: number, lastWeek: number): HubTrendDelta {
	if (lastWeek <= 0) {
		return thisWeek > 0
			? { dir: "up", pct: null, text: "上周为 0" }
			: { dir: "flat", pct: 0, text: "持平" };
	}
	const pct = Math.round(((thisWeek - lastWeek) / lastWeek) * 100);
	if (pct > 0) return { dir: "up", pct, text: `+${pct}%` };
	if (pct < 0) return { dir: "down", pct, text: `${pct}%` };
	return { dir: "flat", pct: 0, text: "持平" };
}

export interface HubTrendRow {
	key: string;
	label: string;
	thisWeek: number | null;
	lastWeek: number | null;
	delta: HubTrendDelta;
}

export interface HubTrendInput {
	/** 变动文件数（gatherWeekTrendData 的 thisWeekFiles / lastWeekFiles） */
	files: [number, number] | null;
	/** 高亮摘录数（本周新增块 / 上周新增块），无数据传 null */
	excerpts: [number, number] | null;
	/** 完成待办数，无数据传 null */
	done: [number, number] | null;
}

/** 本周 vs 上周三行趋势；无数据行 delta 为 flat/—，视图层照「—」显示不伪造。 */
export function buildTrendRows(input: HubTrendInput): HubTrendRow[] {
	const row = (key: string, label: string, pair: [number, number] | null): HubTrendRow => ({
		key,
		label,
		thisWeek: pair?.[0] ?? null,
		lastWeek: pair?.[1] ?? null,
		delta: pair ? trendDelta(pair[0], pair[1]) : { dir: "flat", pct: null, text: "—" },
	});
	return [
		row("files", "变动文件", input.files),
		row("excerpts", "高亮摘录", input.excerpts),
		row("done", "完成待办", input.done),
	];
}

export type HubQuickActionKind = "review" | "inbox" | "export";

export interface HubQuickAction {
	kind: HubQuickActionKind;
	label: string;
	icon: string;
	/** 命令 id（完整，含插件前缀）；视图层直接 executeCommandById */
	command: string;
	/** 依赖的插件是否已安装；false 时视图层禁用并改「去安装」 */
	available?: boolean;
	/** 未安装时点击去社区插件市场 */
	installFallback?: boolean;
}

/** 卡脚高频动作：每张卡最多 1 颗主按钮；命令 id 均为现成注册项。
 * VC-R5：export 接「增量导出（暂存区）」真命令（原来只是跳暂存区视图）；
 * review 依赖高亮块插件，未安装时 available:false → 视图层禁用给「去安装」。 */
export function buildQuickActions(opts: { highlightInstalled?: boolean } = {}): HubQuickAction[] {
	return [
		{
			kind: "review", label: "开始复习", icon: "brain",
			command: "obsidian-highlight-blocks:memory-eco-open",
			available: opts.highlightInstalled !== false,
			installFallback: true,
		},
		{ kind: "inbox", label: "处理收件箱", icon: "inbox", command: "vault-changelog:open-capture-inbox" },
		{ kind: "export", label: "导出增量", icon: "download", command: "vault-changelog:export-incremental-staging" },
	];
}

/** 把三插件泳道摊平成「今日行动清单」候选（视图层再补 title/detail/target） */
export function collectPrioritySeeds(lane: HubTaskLane): Array<{ id: string; kind: HubPriorityKind }> {
	const seeds: Array<{ id: string; kind: HubPriorityKind }> = []
	const push = (id: string, kind: HubPriorityKind, n: number) => {
		for (let i = 0; i < n; i++) seeds.push({ id: `${kind}#${i}`, kind })
	}
	push('vault-overdue', 'overdue-reading', lane.vault.overdueReading)
	push('vault-todo', 'todo-today', lane.vault.todo)
	push('hl-review', 'review-due', lane.highlight.dueReview ?? 0)
	push('hl-question', 'question-open', lane.highlight.openQuestions)
	push('hl-inbox', 'inbox', lane.highlight.inbox)
	push('outline-dup', 'dup-task', lane.outline.pending)
	return seeds
}
