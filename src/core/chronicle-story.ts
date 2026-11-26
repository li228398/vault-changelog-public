// 时光回廊 · 史记三件套（2026-11-01 用户建议）
//
// 用户的原始诉求：
//   ① 「自动识别爆发周 / 沉默月 / 大改日，在一条时间轴上打点，每点配一句人话。
//       有趣在：把编年史从『日志』变成『史记』。一年只有 8 个点，但你记得住。」
//   ② 「一个数字 + 一根分布条：前 10% 的文件贡献了多少改动（比如 78%）。
//       这个数字很扎心 —— 你以为在维护一个库，其实只在维护七篇。」
//   ③ 「回答『我的库在变新鲜还是在变旧』。如果休眠带越来越厚，
//       说明你在不断收新料、但不回访。」
//
// 三条的共同前提：**只读编年史账本**（只追加、不裁剪），不看快照、不读 frontmatter。
// 全部是纯函数 —— 同一个账本永远得到同一个结论，可单测、无 AI、无随机。
//
// ⚠️ 一个必须写在前面的事实：账本从插件启用那天开始记，**老文件没有 file.new 记录**。
// 所以这里所有"文件存量"都用「账本里出现过的文件合集」近似，不号称全库总量。
// 文案里一律写「账本里出现过的 N 篇」，不写「库里有 N 篇」—— 宁可保守，不可吹牛。

import type { ChronicleRecord } from "./chronicle";

const DAY_MS = 86400000;

/** 节拍类型：爆发周 / 沉默月 / 大改日。 */
export type BeatKind = "burst" | "silent" | "bigday";

/** 时间轴上的一个点（一年最多 8 个，见 `detectBeats`）。 */
export interface Beat {
	kind: BeatKind;
	/** 代表时间（epoch ms），用于在轴上定位与排序。 */
	at: number;
	/** 轴上/清单里的短标签，如 `03-14` 或 `2026-05`。 */
	label: string;
	/** 一句人话（带数字，不空泛）。 */
	sentence: string;
	/** 重要度，用于从"每月一个候选"里挑出前 N 个。 */
	weight: number;
	/** 该节拍覆盖的记录条数。 */
	count: number;
	/** 点击跳转用：日视图定位。 */
	dayKey?: string;
	/** 点击跳转用：月视图定位。 */
	monthKey?: string;
}

function pad2(n: number): string {
	return n < 10 ? `0${n}` : String(n);
}

/** 本地时区的日键。 */
export function dayKeyOf(t: number): string {
	const d = new Date(t);
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 本地时区的月键。 */
export function monthKeyOf(t: number): string {
	const d = new Date(t);
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

/** YYYY-MM-DD → UTC 零点毫秒（只用来做日差，避开夏令时的 23/25 小时）。 */
function dayNum(key: string): number {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
	if (!m) return 0;
	return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function median(nums: number[]): number {
	if (!nums.length) return 0;
	const s = nums.slice().sort((a, b) => a - b);
	const mid = Math.floor(s.length / 2);
	return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** 一日之内的事实摘要（句子里要用到"新建几篇 / 改了哪些"）。 */
interface DayCell {
	key: string;
	count: number;
	created: number;
	deleted: number;
	ops: number;
	files: Set<string>;
}

function collectDays(recs: ChronicleRecord[]): DayCell[] {
	const map = new Map<string, DayCell>();
	for (const r of recs) {
		const key = dayKeyOf(r.t);
		let cell = map.get(key);
		if (!cell) {
			cell = { key, count: 0, created: 0, deleted: 0, ops: 0, files: new Set<string>() };
			map.set(key, cell);
		}
		cell.count++;
		if (r.k === "file.new") cell.created++;
		else if (r.k === "file.del") cell.deleted++;
		else if (r.k.startsWith("op.")) cell.ops++;
		if (r.p) cell.files.add(r.p);
	}
	return Array.from(map.values()).sort((a, b) => dayNum(a.key) - dayNum(b.key));
}

/** 把日摘要补成连续序列（空日 count=0），爆发周窗口才不会被"跳过的那几天"算错。 */
function fillDays(days: DayCell[]): DayCell[] {
	if (!days.length) return [];
	const out: DayCell[] = [];
	let cursor = dayNum(days[0].key);
	const last = dayNum(days[days.length - 1].key);
	const byKey = new Map(days.map((d) => [d.key, d]));
	while (cursor <= last) {
		const d = new Date(cursor);
		const key = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
		out.push(byKey.get(key) ?? { key, count: 0, created: 0, deleted: 0, ops: 0, files: new Set<string>() });
		cursor += DAY_MS;
	}
	return out;
}

/** 一句人话：大改日。倍数用中位数日活性做基准，避免"是平常的 1 倍"这种废话。 */
function bigDaySentence(day: DayCell, medianDaily: number): string {
	const ratio = medianDaily >= 2 ? Math.round((day.count / medianDaily) * 10) / 10 : 0;
	const parts: string[] = [];
	if (day.created) parts.push(`新建 ${day.created} 篇`);
	if (day.ops) parts.push(`批量/整理 ${day.ops} 次`);
	const touched = day.files.size ? `动了 ${day.files.size} 篇` : "";
	const detail = [touched, ...parts].filter(Boolean).join("、");
	const times = ratio >= 2 ? `，是平常的 ${ratio} 倍` : "";
	return `${detail || `${day.count} 条记录`}${times}`;
}

/**
 * 挑出一年里值得记住的节拍（默认 8 个）。
 *
 * 规则（写死在这里，方便以后回看为什么这么定）：
 *  1. **每月最多一个**：先在月内选代表（爆发周 > 大改日 > 沉默月），
 *     再跨月按 weight 挑前 limit 个 —— 否则活跃的一个月能占满 8 个点。
 *  2. 爆发周 = 7 天滑窗（空日补零）里记录最多的那一周，且不低于全期中位周和的 1.6 倍。
 *  3. 大改日 = 单日记录 ≥ 全期中位日活的 2 倍，且 ≥ 5 条（低于 5 条算不上"大改"）。
 *  4. 沉默月 = 月记录数 ≤ 中位月记录的 15%（含 0），首月不算（账本可能月初才启用）。
 */
export function detectBeats(recs: ChronicleRecord[], limit = 8): Beat[] {
	if (!recs.length || limit <= 0) return [];
	const sorted = recs.slice().sort((a, b) => a.t - b.t);
	const days = fillDays(collectDays(sorted));

	// ── 日活基准 ──
	const dayCounts = days.map((d) => d.count);
	const medianDaily = median(dayCounts.filter((n) => n > 0));

	// ── 7 天滑窗 ──
	const windowSize = 7;
	const windows: { endIdx: number; sum: number }[] = [];
	for (let i = 0; i + windowSize <= days.length; i++) {
		let sum = 0;
		for (let k = 0; k < windowSize; k++) sum += days[i + k].count;
		windows.push({ endIdx: i + windowSize - 1, sum });
	}
	const medianWindow = median(windows.map((w) => w.sum));

	// ── 月聚合（用于沉默月判定）──
	const byMonth = new Map<string, number>();
	for (const r of sorted) {
		const mk = monthKeyOf(r.t);
		byMonth.set(mk, (byMonth.get(mk) ?? 0) + 1);
	}
	const monthKeys = Array.from(byMonth.keys()).sort();
	const firstMonth = monthKeys[0];
	const medianMonth = median(Array.from(byMonth.values()));

	const candidates: Beat[] = [];

	// ① 爆发周（每处窗口取最好的那个，之后再按月归并）
	let bestWindow: { endIdx: number; sum: number } | null = null;
	for (const w of windows) {
		if (!bestWindow || w.sum > bestWindow.sum) bestWindow = w;
		if (w.sum >= Math.max(6, medianWindow * 1.6)) {
			const b = burstBeat(days, w.endIdx, w.sum);
			if (b) candidates.push(b);
		}
	}
	if (!candidates.length && bestWindow && bestWindow.sum >= 6) {
		const b = burstBeat(days, bestWindow.endIdx, bestWindow.sum);
		if (b) candidates.push(b);
	}

	// ② 大改日
	for (const d of days) {
		if (d.count >= 5 && d.count >= medianDaily * 2) {
			candidates.push({
				kind: "bigday",
				at: dayNum(d.key),
				label: d.key.slice(5),
				sentence: `${d.key.slice(5)} 一天 ${bigDaySentence(d, medianDaily)}`,
				weight: d.count * 1.2,
				count: d.count,
				dayKey: d.key,
			});
		}
	}

	// ③ 沉默月（首月不算：账本可能月中才启用，天然"少"）
	for (const mk of monthKeys.slice(1)) {
		const n = byMonth.get(mk) ?? 0;
		if (n <= Math.max(1, medianMonth * 0.15)) {
			candidates.push({
				kind: "silent",
				at: dayNum(`${mk}-01`),
				label: mk,
				sentence: n === 0 ? `${mk} 整月没有动过仓库` : `${mk} 几乎停笔，整月只有 ${n} 条记录`,
				// 沉默月的"重要度"按全期日均折算：安静的一个月要和忙碌的一周同台竞争
				weight: Math.max(8, medianDaily * 3),
				count: n,
				monthKey: mk,
			});
		}
	}

	// ── 每月只留一个（burst > bigday > silent）──
	const priority: Record<BeatKind, number> = { burst: 3, bigday: 2, silent: 1 };
	const byMonthPick = new Map<string, Beat>();
	for (const b of candidates) {
		const mk = monthKeyOf(b.at);
		const cur = byMonthPick.get(mk);
		if (!cur || priority[b.kind] > priority[cur.kind] ||
			(priority[b.kind] === priority[cur.kind] && b.weight > cur.weight)) {
			byMonthPick.set(mk, b);
		}
	}

	return Array.from(byMonthPick.values())
		.sort((a, b) => b.weight - a.weight)
		.slice(0, limit)
		.sort((a, b) => a.at - b.at);
}

/**
 * 一周窗口 → 爆发周节点。**活跃天数 < 3 就返回 null**：
 * 否则"某一天突然爆了 20 条"也会被算成"爆发周"，把真正的「大改日」挤掉
 * （实测：3 月 14 日单日尖峰会被报成「3 月 8 日起的一周」，读起来像记错了）。
 * 爆发周要的是"连续多天都在写"，单日尖峰交给「大改日」。
 */
function burstBeat(days: DayCell[], endIdx: number, sum: number): Beat | null {
	const startIdx = Math.max(0, endIdx - 6);
	const slice = days.slice(startIdx, endIdx + 1);
	const activeDays = slice.filter((d) => d.count > 0).length;
	if (activeDays < 3) return null;
	const created = slice.reduce((n, d) => n + d.created, 0);
	const ops = slice.reduce((n, d) => n + d.ops, 0);
	const files = new Set<string>();
	for (const d of slice) for (const f of d.files) files.add(f);
	const start = slice[0].key;
	const end = slice[slice.length - 1].key;
	const parts = [`动了 ${files.size} 篇`];
	if (created) parts.push(`新建 ${created} 篇`);
	if (ops) parts.push(`批量/整理 ${ops} 次`);
	return {
		kind: "burst",
		at: dayNum(end),
		label: start.slice(5) === end.slice(5) ? start.slice(5) : `${start.slice(5)}~${end.slice(5)}`,
		sentence: `${start.slice(5)} 起的一周，${sum} 条记录：${parts.join("、")}`,
		weight: sum * 1.05,
		count: sum,
		dayKey: end,
	};
}

/** 集中度结论：前 N% 的文件贡献了多少改动。 */
export interface Concentration {
	/** 账本里出现过的文件数（不是全库总量）。 */
	totalFiles: number;
	/** 取整后的"前 X%"（默认 10）。 */
	topPct: number;
	/** 前 X% 覆盖的篇数（至少 1）。 */
	topFiles: number;
	/** 前 X% 的改动占比（0–1）。 */
	topShare: number;
	/** 判定用：是否高度集中（≥70%）。 */
	concentrated: boolean;
	/** 一句人话结论。 */
	sentence: string;
}

/**
 * 改动集中度：按文件统计「编辑活跃」条数（act.edit），
 * act.edit 少于 20 条时退回全部记录（否则样本太小，结论会飘）。
 */
export function computeConcentration(recs: ChronicleRecord[], topPct = 10): Concentration {
	const edits = recs.filter((r) => r.k === "act.edit" && !!r.p);
	const source = edits.length >= 20 ? edits : recs.filter((r) => !!r.p);
	const counts = new Map<string, number>();
	for (const r of source) counts.set(r.p as string, (counts.get(r.p as string) ?? 0) + 1);
	const totalFiles = counts.size;
	if (!totalFiles) {
		return {
			totalFiles: 0, topPct, topFiles: 0, topShare: 0, concentrated: false,
			sentence: "账本里还没有能统计改动的文件。",
		};
	}
	const sorted = Array.from(counts.values()).sort((a, b) => b - a);
	const total = sorted.reduce((n, v) => n + v, 0);
	const topFiles = Math.max(1, Math.ceil((totalFiles * topPct) / 100));
	const topShare = sorted.slice(0, topFiles).reduce((n, v) => n + v, 0) / Math.max(1, total);
	const pct = Math.round(topShare * 100);
	const concentrated = pct >= 70;
	const rest = totalFiles - topFiles;
	let sentence: string;
	if (concentrated) {
		sentence = `你以为在维护一个库，其实只在维护这 ${topFiles} 篇。`;
	} else if (pct >= 40) {
		sentence = `改动集中在 ${topFiles} 篇上，其余 ${rest} 篇也常有照料。`;
	} else {
		sentence = `改动摊得很平：${topFiles} 篇只占 ${pct}%，你确实在照顾整个库。`;
	}
	return { totalFiles, topPct, topFiles, topShare, concentrated, sentence };
}

/** 某个月的新鲜度三元组（单位：篇）。 */
export interface FreshMonth {
	/** `YYYY-MM`。 */
	key: string;
	/** 本月首次出现的文件（收新料）。 */
	fresh: number;
	/** 本月出现、且更早也出现过的文件（回访）。 */
	revisit: number;
	/** 以前出现过、本月完全没动的文件（休眠）。 */
	dormant: number;
	/** 三者之和 = 截至该月账本里出现过的文件数。 */
	total: number;
}

export interface Freshness {
	months: FreshMonth[];
	/** 休眠占比对月份的斜率（正 = 休眠带在变厚），单位：占比 / 月。 */
	delta: number;
	trend: "thicker" | "thinner" | "flat";
	/** 一句人话结论。 */
	sentence: string;
	/** 样本不足时为 true（少于 3 个月看不出趋势，文案要老实说）。 */
	insufficient: boolean;
}

/**
 * 新鲜度 / 休眠带：按月看「新料 / 回访 / 休眠」三段的厚度。
 *
 * 口径：
 *  - 出现过的文件 = 账本里带 `p` 的记录（老文件在账本启用前就存在，不会被算进来）；
 *  - 休眠 = 截至该月累积出现过、但该月没有任何动作的文件；
 *  - 趋势 = 休眠占比对月份的线性斜率（不足 3 个月只给现状，不下趋势结论）。
 */
export function computeFreshness(recs: ChronicleRecord[], months = 6): Freshness {
	const withPath = recs.filter((r) => !!r.p);
	if (!withPath.length) {
		return {
			months: [], delta: 0, trend: "flat", insufficient: true,
			sentence: "账本里还没有带文件的记录，看不出新鲜度。",
		};
	}
	const byMonth = new Map<string, Set<string>>();
	for (const r of withPath) {
		const mk = monthKeyOf(r.t);
		let set = byMonth.get(mk);
		if (!set) {
			set = new Set<string>();
			byMonth.set(mk, set);
		}
		set.add(r.p as string);
	}
	const keys = Array.from(byMonth.keys()).sort();
	const seen = new Set<string>();
	const out: FreshMonth[] = [];
	for (const mk of keys) {
		const active = byMonth.get(mk) as Set<string>;
		let fresh = 0;
		let revisit = 0;
		for (const p of active) {
			if (seen.has(p)) revisit++;
			else fresh++;
		}
		for (const p of active) seen.add(p);
		const dormant = seen.size - active.size;
		out.push({ key: mk, fresh, revisit, dormant, total: seen.size });
	}
	const tail = out.slice(-months);

	/*
	 * 趋势口径：**休眠占比对月份的线性斜率**，不是「最近 3 月 vs 前 3 月」。
	 *
	 * 为什么换掉最初方案：账本第一个月的 dormant 恒为 0（累积集合刚从 0 起步），
	 * 「前 3 月平均」被这个 0 拉低，于是"每月稳定回访 5 篇"的恒定曲线也会被判成
	 * 「休眠带在变厚」—— 恒定曲线报出趋势，等于瞎猜。斜率对首月的起步偏差不敏感；
	 * 阈值取 0.03/月（半年累计约 18 个百分点，低于它一律算持平）。
	 */
	const shareOf = (m: FreshMonth): number => (m.total ? m.dormant / m.total : 0);
	const recentRows = tail.slice(-3);
	const recentAvg = recentRows.length
		? recentRows.reduce((n, m) => n + shareOf(m), 0) / recentRows.length
		: 0;
	/*
	 * ⚠️ 斜率必须**从第 2 个月算起**（tail.slice(1)）：
	 * 账本第一个月的 dormant 恒为 0（累积集合刚从 0 起步），这个 0 → 稳定值的跳变
	 * 会把任何"每月稳定回访"的曲线都算成上升（实测 slope 0.071/月，误报「休眠带在变厚」）。
	 * 首月不是趋势的一部分，它是账本的起点。
	 */
	const series = tail.slice(1);
	const insufficient = series.length < 3;
	let slope = 0;
	if (!insufficient) {
		const ys = series.map(shareOf);
		const n = ys.length;
		const meanX = (n - 1) / 2;
		const meanY = ys.reduce((a, b) => a + b, 0) / n;
		let cov = 0;
		let varX = 0;
		for (let i = 0; i < n; i++) {
			cov += (i - meanX) * (ys[i] - meanY);
			varX += (i - meanX) ** 2;
		}
		slope = varX ? cov / varX : 0;
	}
	const delta = slope;
	const trend: Freshness["trend"] = insufficient
		? "flat"
		: slope >= 0.03
			? "thicker"
			: slope <= -0.03
				? "thinner"
				: "flat";

	let sentence: string;
	if (insufficient) {
		sentence = `账本还不够长（只有 ${tail.length} 个月），先攒着 —— 满 4 个月才看得出休眠带是在变厚还是变薄。`;
	} else if (trend === "thicker") {
		sentence = `休眠带在变厚：最近 3 个月约 ${Math.round(recentAvg * 100)}% 的笔记没被碰过，你一直在收新料，但老笔记回访少了。`;
	} else if (trend === "thinner") {
		sentence = "休眠带在收窄：最近回访变多，库在变活。";
	} else {
		sentence = `大体持平：最近 3 个月约 ${Math.round(recentAvg * 100)}% 的笔记处于休眠，收料与回访大致平衡。`;
	}
	return { months: tail, delta, trend, sentence, insufficient };
}
