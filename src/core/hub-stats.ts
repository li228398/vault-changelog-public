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
		/** 今天到期需要复习的块数 */
		dueReview: number
		/** 问题台未解决数 */
		openQuestions: number
	}
}

export type HubPriorityKind =
	| 'todo-overdue'
	| 'overdue-reading'
	| 'todo-today'
	| 'review-due'
	| 'inbox'
	| 'dup-task'
	| 'todo-undated'

/** 优先级权重：越小越靠前（与「越该先做」一致） */
const PRIORITY_WEIGHT: Record<HubPriorityKind, number> = {
	'todo-overdue': 0,
	'overdue-reading': 1,
	'todo-today': 2,
	'review-due': 3,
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
	/** 点击后去哪：视图 type 或文件+行 */
	target: { type?: string; filePath?: string; line?: number }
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
			lane.highlight.dueReview +
			lane.highlight.openQuestions,
		unread: matrix.unreadWithBlock + matrix.unreadNoBlock,
		unreadWithBlock: matrix.unreadWithBlock,
		weekChanged: Math.max(0, weekChanged),
	}
}

/** 阻塞项：只认「真逾期/真到期」，用于决定是否显示红色提醒 */
export function countBlockers(lane: HubTaskLane): number {
	return lane.vault.overdueReading + lane.highlight.dueReview
}

/** 把三插件泳道摊平成「今日行动清单」候选（视图层再补 title/detail/target） */
export function collectPrioritySeeds(lane: HubTaskLane): Array<{ id: string; kind: HubPriorityKind }> {
	const seeds: Array<{ id: string; kind: HubPriorityKind }> = []
	const push = (id: string, kind: HubPriorityKind, n: number) => {
		for (let i = 0; i < n; i++) seeds.push({ id: `${kind}#${i}`, kind })
	}
	push('vault-overdue', 'overdue-reading', lane.vault.overdueReading)
	push('vault-todo', 'todo-today', lane.vault.todo)
	push('hl-review', 'review-due', lane.highlight.dueReview)
	push('hl-inbox', 'inbox', lane.highlight.inbox)
	push('outline-dup', 'dup-task', lane.outline.pending)
	return seeds
}
