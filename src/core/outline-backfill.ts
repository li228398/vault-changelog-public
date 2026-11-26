/**
 * 大纲「补录条目」的**计划计算**（纯函数，2026-10-23）。
 *
 * 背景：条目日期长期等于「收录那天」，而 `firstWriteDates`（快照版本链）里才有
 * 真正写下的那天。漏收录的日子**根本没有条目**，「按写作日重排」改不了不存在的行，
 * 所以需要补录：对每个「标题的真实写作日」，如果那天没有对应条目，就补一条。
 *
 * 本文件只回答"该补哪些"，不碰 IO —— 扫描（读快照）、预览模态、执行（写条目）
 * 都在视图侧，便于单测这里最容易错的日子/去重/封顶逻辑。
 * 实施规范见 文档储存/2026-10-23/大纲补录与写作时间轴-实施规范.md。
 */

export interface BackfillInput {
	/** 笔记路径 */
	path: string;
	/** 标题 → 真实写作日（YYYY-MM-DD；来自 firstWriteDates） */
	dates: Map<string, string>;
}

export interface BackfillItem {
	/** 要补录到的那天（YYYY-MM-DD） */
	date: string;
	path: string;
	title: string;
}

export interface BackfillOptions {
	/** 范围起（含，YYYY-MM-DD） */
	from: string;
	/** 范围止（含，YYYY-MM-DD） */
	to: string;
	/** 单次封顶，默认 200 */
	cap?: number;
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** 字符串日期可直接比较（ISO），顺手挡住明显非法的值。 */
function validDate(d: string): boolean {
	return ISO.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`));
}

/**
 * 计算待补录条目。
 *
 * 规则：
 * - 只补 `[from, to]` 窗口内的日子（默认最近 7 天，见规范的默认值）；
 * - `hasEntry(date, path, title)` 为 true 的**不补**（去重，避免和已有条目重复）；
 * - 日期非法 / 标题为空的跳过；
 * - 结果按 日期 → 路径 → 标题 排序，便于预览模态按天分组；
 * - 封顶 `cap` 条（默认 200），超出部分下一轮再补。
 */
export function planBackfill(
	inputs: BackfillInput[],
	hasEntry: (date: string, path: string, title: string) => boolean,
	opts: BackfillOptions,
): BackfillItem[] {
	const cap = opts.cap && opts.cap > 0 ? opts.cap : 200;
	const out: BackfillItem[] = [];
	for (const input of inputs) {
		for (const [title, date] of input.dates) {
			if (out.length >= cap) break;
			const t = (title ?? "").trim();
			if (!t) continue;
			if (!validDate(date)) continue;
			if (date < opts.from || date > opts.to) continue;
			if (hasEntry(date, input.path, t)) continue;
			out.push({ date, path: input.path, title: t });
		}
	}
	out.sort(
		(a, b) => a.date.localeCompare(b.date) || a.path.localeCompare(b.path) || a.title.localeCompare(b.title),
	);
	return out.slice(0, cap);
}

/** 按天分组（预览模态直接用它渲染，顺序即日期升序）。 */
export function groupByDate(items: BackfillItem[]): Array<{ date: string; items: BackfillItem[] }> {
	const groups: Array<{ date: string; items: BackfillItem[] }> = [];
	for (const it of items) {
		const last = groups[groups.length - 1];
		if (last && last.date === it.date) last.items.push(it);
		else groups.push({ date: it.date, items: [it] });
	}
	return groups;
}
