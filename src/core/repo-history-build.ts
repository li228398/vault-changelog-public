/**
 * 「仓库全历史变化」数据层（知识地图新模块，2026-10-30）。
 *
 * 规格：`WorkBuddy产出/新仓库变动插件设计/仓库全历史变化-功能规格.md`（WorkBuddy 产出，仅作设计依据）。
 *
 * 口径（**必须守住，改之前先读规格 §3.1**）：
 *  ① **累计而非分段**：每个点 = 截至该时刻的累计总量，不是当期增量。
 *     规格里的例子：2025 累计 100、2026 当年 +30 → 2026 点必须是 **130**，不是 30。
 *  ② 同时给出当期增量 `delta*`，只在下钻卡里显示。
 *  ③ 双度量（文件数 / 字数）共用同一批点，切换在组件内部完成，**不重算、不重扫全库**。
 *
 * 数据来源与精度（这是本模块最需要知道的一件事）：
 *  - **文件数**：`KmNote.createdTs`（= `f.stat.ctime`）直方图 → **精确**，且零额外成本
 *    （视图已经为知识地图构造过 `KmNote[]`）。
 *  - **字数**：仓库**没有**「某历史时点的全库字数」（只有当期净增 `FileChange.netWords`、
 *    以及看板 `year-growth.ts` 那套"实时总量 − 之后月份净变动"的锚定回推，要读全库 + 多月份查询）。
 *    所以这里用 **`createdTs` 归集各篇当前字数**：把每篇的 `wordCount` 记在它**创建那一月**。
 *    含义是「按创建日归集」的成长曲线 —— 一篇 2020 年建、后来写到 2 万字的笔记，会整笔算在 2020 年。
 *    这会让曲线**偏早**（早期被高估、后期被低估），但零成本、可解释、纯函数；
 *    UI 上必须写明这个口径，别让用户以为读的是逐日快照。
 */

import { domainOf, type KmNote } from "./knowledge-map-build";

export type HistoryLevel = "all" | "year" | "month";
export type HistoryMetric = "files" | "words";

export interface HistoryScope {
	level: HistoryLevel;
	/** level === "year" 时必填 */
	year?: number;
	/** level === "month" 时必填，形如 "2026-10" */
	month?: string;
}

/** 下钻卡 / 悬停里点开的那篇笔记：带 `ts`，才能跳到「它被创建那会儿」的版本（P2）。 */
export interface TopNote {
	name: string;
	path: string;
	wordDelta: number;
	/** 该篇的「最早可见时间」（与曲线口径一致：min(ctime, mtime)） */
	ts: number;
}

export interface HistoryPoint {
	/** 年点 "2024" / 月点 "2024-03" / 日点 "2024-03-05" */
	key: string;
	/** 轴标签 "2024" / "3月" / "5日" */
	label: string;
	cumFiles: number;
	cumWords: number;
	deltaFiles: number;
	deltaWords: number;
	/** 该期内文件数增量最大的领域 */
	topDomain?: { name: string; delta: number };
	/** 该期内**首次出现**的领域（仓库里几乎不会出现"消失"，故只记新增） */
	domainAdded: string[];
	/** 该期内按字数排前 3 的笔记 */
	topNotes: TopNote[];
}

/** 日级点（月视图用；与 HistoryPoint 分开是因为日视图不参与上下钻）。 */
export interface DayPoint {
	/** "2026-10-05" */
	key: string;
	/** "5日" */
	label: string;
	day: number;
	cumFiles: number;
	cumWords: number;
	deltaFiles: number;
	deltaWords: number;
}

/** 某个月的逐日累计序列（P2：日级下钻 + 跨月对比共用）。 */
export interface MonthDays {
	month: string;
	/** 1 号 → 最后一天（当月只到"今天"；未来月份为空） */
	days: DayPoint[];
	/** 该月起点之前的累计（= 上月末） */
	baseFiles: number;
	baseWords: number;
	deltaFiles: number;
	deltaWords: number;
	topDomain?: { name: string; delta: number };
	domainAdded: string[];
	topNotes: TopNote[];
}

export interface RepoHistoryResult {
	level: HistoryLevel;
	year?: number;
	/** level === "month" 时回填，形如 "2026-10" */
	month?: string;
	points: HistoryPoint[];
	metric: HistoryMetric;
	/** scope 起点之前的累计（下钻时曲线不从 0 起，接在历史总量上） */
	baseFiles: number;
	baseWords: number;
	/** 全库最终累计 */
	totalFiles: number;
	totalWords: number;
	/** scope 内增量合计（下钻卡用） */
	deltaFiles: number;
	deltaWords: number;
}

export interface MonthBucket {
	files: number;
	words: number;
	/** 领域 → 当月新增文件数 */
	domains: Map<string, number>;
	/**
	 * 当月新建的笔记（**不截断**：日级下钻要按天过滤，截断会让某些天丢条目）。
	 * 总量与输入的 `KmNote[]` 同阶，不额外占内存；排序放到查询时做。
	 */
	notes: Array<{ name: string; path: string; words: number; ts: number; domains: string[] }>;
}

export interface RepoHistoryData {
	/** 连续月份轴 "YYYY-MM"（首月 → 本月，无空洞） */
	months: string[];
	/** 与 months 等长的月末累计（前缀和） */
	cumFiles: number[];
	cumWords: number[];
	/** 各年列表（升序，含首年与今年） */
	years: number[];
	/** 每月原始桶 */
	byMonth: Map<string, MonthBucket>;
	/** 领域 → 首次出现的月份（用于"本期新增领域"） */
	domainFirstMonth: Map<string, string>;
	totalFiles: number;
	totalWords: number;
	/** 有多少篇笔记没有创建时间（被跳过），UI 可据此提示口径 */
	skipped: number;
}

const pad2 = (n: number): string => (n < 10 ? "0" + n : String(n));

/** 时间戳 → 本地月份 "YYYY-MM"（与知识地图其它模块的 monthKey 同口径）。 */
export function historyMonthOf(ts: number): string {
	const d = new Date(ts);
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

function monthLabel(month: string): string {
	const [y, m] = month.split("-");
	return `${y}年${Number(m)}月`;
}

function noteName(path: string): string {
	const base = path.split("/").pop() ?? path;
	return base.replace(/\.md$/i, "");
}

/** 月份区间（含端点）展开成连续数组。 */
function monthRange(from: string, to: string): string[] {
	const [fy, fm] = from.split("-").map(Number);
	const [ty, tm] = to.split("-").map(Number);
	const out: string[] = [];
	let y = fy;
	let m = fm;
	// 上限保护：即便创建时间被写坏成 1970，也不至于展开几千个点
	let guard = 0;
	while ((y < ty || (y === ty && m <= tm)) && guard++ < 1200) {
		out.push(`${y}-${pad2(m)}`);
		m += 1;
		if (m > 12) {
			m = 1;
			y += 1;
		}
	}
	return out;
}

/**
 * 一次性把 `KmNote[]` 打成按月桶，并算出连续月份轴与前缀和。
 *
 * 纯函数、无 IO：调用方每次全库刷新时构造一次即可（视图本来就要构造 `KmNote[]`）。
 */
export function buildRepoHistoryData(notes: KmNote[], opts: { roots?: string[] } = {}): RepoHistoryData {
	const byMonth = new Map<string, MonthBucket>();
	const domainFirstMonth = new Map<string, string>();
	let skipped = 0;
	let minMonth = "";
	let maxMonth = "";

	for (const n of notes) {
		// **最早可见时间**：`ctime` 会被「文件被拷贝/同步进库」刷成导入那一刻 —— 整个库挤在一两个月里，
		// 累计曲线退化成一条竖线（2026-10-30 用户实测：606 篇全在 2026-08~10，图上只有一个点）。
		// `mtime` 在拷贝时通常保留原值（用户库铺开到 2024-04 起），取两者较早的那个即可回到真实历史。
		const ct = n.createdTs;
		const mt = n.mtimeTs;
		const ts = mt && mt > 0 && ct && mt < ct ? mt : ct;
		if (!ts || !Number.isFinite(ts) || ts <= 0) {
			skipped += 1;
			continue;
		}
		const mk = historyMonthOf(ts);
		if (!minMonth || mk < minMonth) minMonth = mk;
		if (!maxMonth || mk > maxMonth) maxMonth = mk;

		let b = byMonth.get(mk);
		if (!b) {
			b = { files: 0, words: 0, domains: new Map(), notes: [] };
			byMonth.set(mk, b);
		}
		b.files += 1;
		b.words += n.wordCount;

		// 一篇笔记可能挂多个领域标签：各自 +1（与领域卡的 docCount 口径一致）
		const seen = new Set<string>();
		for (const tag of n.tags) {
			const d = domainOf(tag, opts.roots);
			if (!d || seen.has(d)) continue;
			seen.add(d);
			b.domains.set(d, (b.domains.get(d) ?? 0) + 1);
			const first = domainFirstMonth.get(d);
			if (!first || mk < first) domainFirstMonth.set(d, mk);
		}
		// `ts`/`domains` 留给日级下钻用（按天过滤 + 当天 Top 领域）；不在这里排序/截断
		b.notes.push({ name: noteName(n.path), path: n.path, words: n.wordCount, ts, domains: [...seen] });
	}

	if (!minMonth) {
		const now = historyMonthOf(Date.now());
		return {
			months: [now],
			cumFiles: [0],
			cumWords: [0],
			years: [Number(now.slice(0, 4))],
			byMonth,
			domainFirstMonth,
			totalFiles: 0,
			totalWords: 0,
			skipped,
		};
	}

	// 轴一定延伸到「本月」：否则最近几个月的新建会看不见（用户会以为没统计到）
	const thisMonth = historyMonthOf(Date.now());
	if (thisMonth > maxMonth) maxMonth = thisMonth;
	const months = monthRange(minMonth, maxMonth);
	const cumFiles: number[] = [];
	const cumWords: number[] = [];
	let f = 0;
	let w = 0;
	for (const m of months) {
		const b = byMonth.get(m);
		if (b) {
			f += b.files;
			w += b.words;
		}
		cumFiles.push(f);
		cumWords.push(w);
	}

	const years: number[] = [];
	const firstYear = Number(months[0].slice(0, 4));
	const lastYear = Number(months[months.length - 1].slice(0, 4));
	for (let y = firstYear; y <= lastYear && years.length < 200; y++) years.push(y);

	return {
		months,
		cumFiles,
		cumWords,
		years,
		byMonth,
		domainFirstMonth,
		totalFiles: f,
		totalWords: w,
		skipped,
	};
}

/** 月份 → 该月末累计（超出轴范围时夹到两端）。 */
function cumAt(data: RepoHistoryData, month: string): { files: number; words: number } {
	const idx = data.months.indexOf(month);
	if (idx >= 0) return { files: data.cumFiles[idx], words: data.cumWords[idx] };
	if (month < data.months[0]) return { files: 0, words: 0 };
	return {
		files: data.cumFiles[data.cumFiles.length - 1] ?? 0,
		words: data.cumWords[data.cumWords.length - 1] ?? 0,
	};
}

/** 汇总一段月份区间（含端点）的增量、Top 领域 / 新增领域 / Top 笔记。 */
function summarize(
	data: RepoHistoryData,
	from: string,
	to: string,
): {
	deltaFiles: number;
	deltaWords: number;
	topDomain?: { name: string; delta: number };
	domainAdded: string[];
	topNotes: TopNote[];
} {
	const domains = new Map<string, number>();
	const notes: TopNote[] = [];
	let deltaFiles = 0;
	let deltaWords = 0;
	for (const m of data.months) {
		if (m < from || m > to) continue;
		const b = data.byMonth.get(m);
		if (!b) continue;
		deltaFiles += b.files;
		deltaWords += b.words;
		for (const [d, n] of b.domains) domains.set(d, (domains.get(d) ?? 0) + n);
		for (const n of b.notes) notes.push({ name: n.name, path: n.path, wordDelta: n.words, ts: n.ts });
	}
	let topDomain: { name: string; delta: number } | undefined;
	for (const [name, delta] of domains) {
		if (!topDomain || delta > topDomain.delta) topDomain = { name, delta };
	}
	const domainAdded = [...data.domainFirstMonth.entries()]
		.filter(([, first]) => first >= from && first <= to)
		.map(([name]) => name)
		.sort();
	notes.sort((a, b) => b.wordDelta - a.wordDelta);
	return {
		deltaFiles,
		deltaWords,
		topDomain,
		domainAdded,
		topNotes: notes.slice(0, 3),
	};
}

/**
 * 某个月的**逐日**累计序列（P2：日级下钻 + 跨月对比共用）。
 *
 * - 日级下钻：画「这个月每天长多少」；
 * - 跨月对比：把两个月份各算一次，逐日对齐叠加（两边都从自己的期初起算，看形状而不是绝对值）。
 *
 * 口径与年/月视图一致：`cum = 上月末累计 + 本月至今新增`，
 * 所以「3 号」这个点读作「到 3 号为止，全库共多少」。当月只画到**今天**，未来月份不画点。
 */
export function buildMonthDays(data: RepoHistoryData, month: string): MonthDays {
	const [y, m] = month.split("-").map(Number);
	const prevMonth = m === 1 ? `${y - 1}-12` : `${y}-${pad2(m - 1)}`;
	const base = cumAt(data, prevMonth);
	const bucket = data.byMonth.get(month);

	const lastMonth = data.months[data.months.length - 1];
	let dayCount = 0;
	if (lastMonth && month <= lastMonth) {
		const daysInMonth = new Date(y, m, 0).getDate();
		const now = new Date();
		const isThisMonth = now.getFullYear() === y && now.getMonth() + 1 === m;
		dayCount = isThisMonth ? Math.min(daysInMonth, now.getDate()) : daysInMonth;
	}

	const perDay = new Map<number, { files: number; words: number }>();
	if (bucket) {
		for (const n of bucket.notes) {
			const d = new Date(n.ts).getDate();
			const cur = perDay.get(d) ?? { files: 0, words: 0 };
			cur.files += 1;
			cur.words += n.words;
			perDay.set(d, cur);
		}
	}

	const days: DayPoint[] = [];
	let f = base.files;
	let w = base.words;
	for (let d = 1; d <= dayCount; d++) {
		const inc = perDay.get(d);
		if (inc) {
			f += inc.files;
			w += inc.words;
		}
		days.push({
			key: `${month}-${pad2(d)}`,
			label: `${d}日`,
			day: d,
			cumFiles: f,
			cumWords: w,
			deltaFiles: inc?.files ?? 0,
			deltaWords: inc?.words ?? 0,
		});
	}

	const sum = summarize(data, month, month);
	return {
		month,
		days,
		baseFiles: base.files,
		baseWords: base.words,
		deltaFiles: sum.deltaFiles,
		deltaWords: sum.deltaWords,
		topDomain: sum.topDomain,
		domainAdded: sum.domainAdded,
		topNotes: sum.topNotes,
	};
}

/**
 * 按 scope 返回**单层累计序列**。
 *
 * - `level: "all"` → X 轴是年（用户 2026-10-28 拍板「默认年粒度」，年 → 月下钻看细节）；
 * - `level: "year"` → X 轴是该年 12 个月（今年只到当前月，不画未来）；
 * - `level: "month"` → X 轴是该月每一天（P2，只到本月今天）。
 */
export function buildRepoHistorySeries(
	data: RepoHistoryData,
	scope: HistoryScope,
	metric: HistoryMetric = "files",
): RepoHistoryResult {
	if (scope.level === "month" && scope.month) {
		const md = buildMonthDays(data, scope.month);
		const points: HistoryPoint[] = md.days.map((d) => ({
			key: d.key,
			label: d.label,
			cumFiles: d.cumFiles,
			cumWords: d.cumWords,
			deltaFiles: d.deltaFiles,
			deltaWords: d.deltaWords,
			// 逐日不重复算 Top 领域 / Top 笔记：整月的已经在下钻卡里给了，逐日算会让每个点都背一份
			domainAdded: [],
			topNotes: [],
		}));
		return {
			level: "month",
			month: scope.month,
			points,
			metric,
			baseFiles: md.baseFiles,
			baseWords: md.baseWords,
			totalFiles: data.totalFiles,
			totalWords: data.totalWords,
			deltaFiles: md.deltaFiles,
			deltaWords: md.deltaWords,
		};
	}

	if (scope.level === "year" && typeof scope.year === "number") {
		const y = scope.year;
		const lastMonthOfYear = `${y}-12`;
		const realEnd = data.months[data.months.length - 1];
		const end = realEnd < lastMonthOfYear ? realEnd : lastMonthOfYear;
		const startMonth = `${y}-01`;
		const baseMonth = `${y - 1}-12`;
		const base = cumAt(data, baseMonth);

		const points: HistoryPoint[] = [];
		let prevFiles = base.files;
		let prevWords = base.words;
		for (let m = 1; m <= 12; m++) {
			const mk = `${y}-${pad2(m)}`;
			if (mk > end) break;
			const cum = cumAt(data, mk);
			const sum = summarize(data, mk, mk);
			points.push({
				key: mk,
				label: `${m}月`,
				cumFiles: cum.files,
				cumWords: cum.words,
				deltaFiles: cum.files - prevFiles,
				deltaWords: cum.words - prevWords,
				topDomain: sum.topDomain,
				domainAdded: sum.domainAdded,
				topNotes: sum.topNotes,
			});
			prevFiles = cum.files;
			prevWords = cum.words;
		}
		const whole = summarize(data, startMonth, end);
		return {
			level: "year",
			year: y,
			points,
			metric,
			baseFiles: base.files,
			baseWords: base.words,
			totalFiles: data.totalFiles,
			totalWords: data.totalWords,
			deltaFiles: whole.deltaFiles,
			deltaWords: whole.deltaWords,
		};
	}

	// 全史：按年
	const points: HistoryPoint[] = [];
	let prevFiles = 0;
	let prevWords = 0;
	for (const y of data.years) {
		const endMonth = `${y}-12` > data.months[data.months.length - 1] ? data.months[data.months.length - 1] : `${y}-12`;
		const cum = cumAt(data, endMonth);
		const sum = summarize(data, `${y}-01`, endMonth);
		points.push({
			key: String(y),
			label: String(y),
			cumFiles: cum.files,
			cumWords: cum.words,
			deltaFiles: cum.files - prevFiles,
			deltaWords: cum.words - prevWords,
			topDomain: sum.topDomain,
			domainAdded: sum.domainAdded,
			topNotes: sum.topNotes,
		});
		prevFiles = cum.files;
		prevWords = cum.words;
	}
	return {
		level: "all",
		points,
		metric,
		baseFiles: 0,
		baseWords: 0,
		totalFiles: data.totalFiles,
		totalWords: data.totalWords,
		deltaFiles: data.totalFiles,
		deltaWords: data.totalWords,
	};
}

/** "2026-10" → "2026-09"（跨年自动回退到上一年 12 月） */
export function prevMonthOf(month: string): string {
	const [y, m] = month.split("-").map(Number);
	return m === 1 ? `${y - 1}-12` : `${y}-${pad2(m - 1)}`;
}

/** "2026-10" → "2025-10"（去年同月） */
export function sameMonthLastYear(month: string): string {
	const [y, m] = month.split("-").map(Number);
	return `${y - 1}-${pad2(m)}`;
}

export { monthLabel };
