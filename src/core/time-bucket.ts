/**
 * 时间树（按「年 → 月」做虚拟文件夹）的纯工具层。
 *
 * 只负责「给定一组文件的创建时间 → 年 / 月分组」，**不关心时间从哪来**：
 * 编年史 `file.new`、快照 `createdAt`、frontmatter 日期、`stat.ctime` 由调用方决定，
 * 本模块对拿不到时间的输入一律归入「未知时间」，绝不猜。
 *
 * 时区铁律：月份归属一律取**本地**年月。用 `toISOString()` 切 UTC 会把东八区的
 * 「10 月 1 日凌晨」算成 9 月 —— 与 `fmtDay/dateKey` 的口径保持一致。
 */

/** 拿不到时间的分组 key（调用方可覆盖成自己的文案，如「未知时间」）。 */
export const UNKNOWN_TIME_KEY = "__unknown__";

export interface TimeEntry {
	path: string;
	/** ISO 字符串 / 毫秒时间戳 / 纯日期 "YYYY-MM-DD"；空值或不可解析 → 未知时间 */
	createdAt?: string | number | null;
}

export interface MonthNode {
	/** "YYYY-MM" */
	key: string;
	/** "MM" */
	month: string;
	/** 该月全部文件（扁平，供字数统计 / 兼容旧引用） */
	paths: string[];
	/** 按「日」进一步分组（供「日」层级渲染；未知时间月份无此字段） */
	days?: DayNode[];
}

/** 月内按日分组：形成「年 → 月 → 日 → 文件」四档虚拟文件夹，避免同月多篇贴成一长条。 */
export interface DayNode {
	/** "YYYY-MM-DD" */
	key: string;
	/** "DD" */
	day: string;
	paths: string[];
}

export interface YearNode {
	/** "YYYY"，或未知分组的 label */
	year: string;
	/** 该年下的文件总数（子月之和） */
	count: number;
	months: MonthNode[];
}

/** Date → 本地年月。 */
function ymOf(d: Date): string {
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/** 带时区标识（Z 或 ±hh:mm）→ 真解析后再换本地；否则按字面切片。 */
function hasZoneMark(s: string): boolean {
	return /[zZ]$|[+-]\d{2}:?\d{2}$/.test(s);
}

function toLocalYm(input: string | number): string | null {
	if (typeof input === "number") {
		if (!Number.isFinite(input)) return null;
		return ymOf(new Date(input));
	}
	const s = input.trim();
	if (!s) return null;
	// 纯 "YYYY-MM-DD" / "YYYY-MM-DD HH:mm" 这类无时区字符串：直接按字面取，
	// 否则 Date 会按 UTC 午夜解析，再换算成本地时间就可能落到前一天。
	if (!hasZoneMark(s)) {
		const m = s.match(/^(\d{4})-(\d{2})/);
		if (m) return `${m[1]}-${m[2]}`;
	}
	const ms = Date.parse(s);
	if (Number.isNaN(ms)) return null;
	return ymOf(new Date(ms));
}

/** 取本地年月 "YYYY-MM"；取不到返回 null（交由调用方归入未知时间）。 */
export function monthKeyOf(input: string | number | null | undefined): string | null {
	if (input === null || input === undefined) return null;
	return toLocalYm(input);
}

function byPathAsc(a: string, b: string): number {
	return a.localeCompare(b);
}

/**
 * 构建「年 → 月 → 日 → 文件」树。
 *
 * - 默认新的在上（年、月、日都降序）；
 * - 未知时间**恒排最后**（不受降序影响，它是兜底不该抢占首屏）；
 * - 月份内文件按路径升序，并同时按「日」分出 `days`（供「日」层级渲染）；
 * - 每个 `MonthNode` 仍保留扁平 `paths`，供字数统计与历史引用，不需为分层重算。
 */
export function buildYearMonthTree(
	entries: TimeEntry[],
	opts: { desc?: boolean; unknownLabel?: string } = {},
): YearNode[] {
	const desc = opts.desc !== false;
	const label = opts.unknownLabel ?? UNKNOWN_TIME_KEY;

	const months = new Map<string, { paths: string[]; days: Map<string, string[]> }>();
	const unknown: string[] = [];
	for (const e of entries) {
		const full = dayKeyOf(e.createdAt);
		if (!full) {
			unknown.push(e.path);
			continue;
		}
		const mk = full.slice(0, 7);
		const dk = full.slice(8, 10);
		const bucket = months.get(mk);
		if (bucket) {
			bucket.paths.push(e.path);
			const d = bucket.days.get(dk);
			if (d) d.push(e.path);
			else bucket.days.set(dk, [e.path]);
		} else {
			const dm = new Map<string, string[]>();
			dm.set(dk, [e.path]);
			months.set(mk, { paths: [e.path], days: dm });
		}
	}

	const byYear = new Map<string, MonthNode[]>();
	for (const [mk, bucket] of months) {
		const [y, m] = mk.split("-");
		const daysArr: DayNode[] = [...bucket.days.entries()]
			.map(([dk, paths]) => ({ key: `${mk}-${dk}`, day: dk, paths: [...paths].sort(byPathAsc) }))
			.sort((a, b) => (desc ? b.key.localeCompare(a.key) : a.key.localeCompare(b.key)));
		const node: MonthNode = {
			key: mk,
			month: m,
			paths: [...bucket.paths].sort(byPathAsc),
			days: daysArr,
		};
		const list = byYear.get(y);
		if (list) list.push(node);
		else byYear.set(y, [node]);
	}

	const out: YearNode[] = [...byYear.entries()].map(([year, list]) => {
		list.sort((a, b) => (desc ? b.key.localeCompare(a.key) : a.key.localeCompare(b.key)));
		return {
			year,
			count: list.reduce((n, mm) => n + mm.paths.length, 0),
			months: list,
		};
	});
	out.sort((a, b) => (desc ? b.year.localeCompare(a.year) : a.year.localeCompare(b.year)));

	if (unknown.length) {
		out.push({
			year: label,
			count: unknown.length,
			months: [{ key: label, month: "", paths: unknown.sort(byPathAsc) }],
		});
	}
	return out;
}

/** 取本地「年-月-日」；取不到返回 null（交由调用方归入未知时间）。 */
export function dayKeyOf(input: string | number | null | undefined): string | null {
	if (input === null || input === undefined) return null;
	if (typeof input === "number") {
		if (!Number.isFinite(input)) return null;
		return dayOf(new Date(input));
	}
	const s = String(input).trim();
	if (!s) return null;
	if (!hasZoneMark(s)) {
		const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
		if (m) return `${m[1]}-${m[2]}-${m[3]}`;
	}
	const ms = Date.parse(s);
	if (Number.isNaN(ms)) return null;
	return dayOf(new Date(ms));
}

function dayOf(d: Date): string {
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
