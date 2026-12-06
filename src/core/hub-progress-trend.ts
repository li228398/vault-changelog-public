/**
 * 全局中枢 · 整理进度趋势（2026-11-30）
 * ------------------------------------------------------------------
 * 用户口径（原话）：「既可以展示过往的整理进度，也可以预测未来整理进度；
 *  实线、虚线和区间带区分事实与估计；别只画一条漂亮的上升曲线，预测的前提和波动范围也要有位置。
 *  预测不要下预测，可以根据过往数据猜测未来适合的整理节奏。」
 *
 * 落地原则：
 *  1. 过去 = 真实每日快照（readRatio 0–100），同日覆盖；没有快照就只有点、不连线、不编造。
 *  2. 未来**不断言某天会到 X%**——只外推「若维持近 N 天实际日均节奏」的虚线，
 *     并把历史日增量的 min/max 画成区间带，写明前提。样本不足时不画未来。
 *  3. 全模块纯函数，不碰 IO；快照读写在 hub-progress-store.ts。
 */

/** 一条每日快照（真实采集） */
export interface ProgressPoint {
	/** YYYY-MM-DD */
	day: string;
	/** 当日已读占比 0–100（整数） */
	ratio: number;
	/** 当日已读篇数（用于解释前提） */
	readTotal: number;
	/** 当日库内总篇数 */
	total: number;
}

/** 未来外推的一个点 */
export interface ForecastPoint {
	day: string;
	/** 中位估计（虚线） */
	center: number;
	/** 乐观上沿 */
	high: number;
	/** 保守下沿 */
	low: number;
}

export interface ProgressTrend {
	/** 真实历史，按日期升序 */
	history: ProgressPoint[];
	/** 未来外推（样本不足为 []） */
	forecast: ForecastPoint[];
	/** 是否为「样本不足，不预测」 */
	insufficient: boolean;
	/** 一句前提说明，直接展示；解释「未来线是怎么来的」 */
	premise: string;
	/** 历史日均增量（百分点/天），样本不足为 null */
	dailyDelta: number | null;
}

/** 形成有效预测至少需要几天真实快照 */
export const MIN_POINTS_FOR_FORECAST = 3;
/** 未来外推天数 */
export const FORECAST_DAYS = 7;
/** 比率上限，防止脏数据画出界 */
const CLAMP_MAX = 100;

/** 日期键 + 天数，返回 YYYY-MM-DD（本地时区，纯函数） */
export function addDays(day: string, n: number): string {
	const [y, m, d] = day.split("-").map(Number);
	if (!y || !m || !d) return day;
	const dt = new Date(y, m - 1, d);
	dt.setDate(dt.getDate() + n);
	return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

/** 日间距（天），异常返回 0 */
function dayDiff(a: string, b: string): number {
	const pa = a.split("-").map(Number);
	const pb = b.split("-").map(Number);
	if (pa.length !== 3 || pb.length !== 3) return 0;
	const ta = new Date(pa[0], pa[1] - 1, pa[2]).getTime();
	const tb = new Date(pb[0], pb[1] - 1, pb[2]).getTime();
	if (!Number.isFinite(ta) || !Number.isFinite(tb)) return 0;
	return Math.round((tb - ta) / 86400000);
}

/** 把外部快照归整为按日升序、去重（同日取最后）、ratio 夹在 0–100 */
export function normalizePoints(raw: unknown): ProgressPoint[] {
	if (!Array.isArray(raw)) return [];
	const byDay = new Map<string, ProgressPoint>();
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const p = item as Partial<ProgressPoint>;
		if (typeof p.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(p.day)) continue;
		if (typeof p.ratio !== "number" || !Number.isFinite(p.ratio)) continue;
		const point: ProgressPoint = {
			day: p.day,
			ratio: Math.max(0, Math.min(CLAMP_MAX, p.ratio)),
			readTotal: typeof p.readTotal === "number" && p.readTotal >= 0 ? p.readTotal : 0,
			total: typeof p.total === "number" && p.total >= 0 ? p.total : 0,
		};
		byDay.set(p.day, point); // 同日后来者覆盖
	}
	return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}

/**
 * 从真实历史生成趋势。
 * - 日均增量 = 相邻快照 (Δratio / Δday) 的平均；若当天没打开 Obsidian，Δday>1 按真实天数摊薄。
 * - 波动带 = 这些日增量的最小/最大（再夹到 0–100）。
 * - 未来 center = 最后一个真实点 + 日均增量 × 天数；high/low 同理用 max/min。
 * - 全为「如果维持这个节奏」的条件句，不断言会达到（premise 明说）。
 */
export function buildProgressTrend(raw: unknown, today: string): ProgressTrend {
	const history = normalizePoints(raw);
	const base: ProgressTrend = {
		history,
		forecast: [],
		insufficient: true,
		premise: history.length === 0
			? "还没有历史快照；从今天起每天自动记录一次，攒够 3 天才会给出节奏参考。"
			: `已记录 ${history.length} 天；攒够 ${MIN_POINTS_FOR_FORECAST} 天才会给出节奏参考。`,
		dailyDelta: null,
	};
	if (history.length < MIN_POINTS_FOR_FORECAST) return base;

	const deltas: number[] = [];
	for (let i = 1; i < history.length; i++) {
		const prev = history[i - 1];
		const cur = history[i];
		const days = dayDiff(prev.day, cur.day);
		if (days <= 0) continue;
		deltas.push((cur.ratio - prev.ratio) / days);
	}
	if (deltas.length === 0) {
		return { ...base, premise: "快照日期异常，暂时无法计算节奏。" };
	}

	const avg = deltas.reduce((s, d) => s + d, 0) / deltas.length;
	const lo = Math.min(...deltas);
	const hi = Math.max(...deltas);
	const last = history[history.length - 1];
	const lastRatio = last.ratio;

	// 趋势已经满载/回落时不外推上升：日均 ≤0 时只给一条持平线，区间带也压平。
	const centerDelta = Math.max(0, avg);
	const lowDelta = Math.max(0, Math.min(lo, centerDelta));
	const highDelta = Math.max(centerDelta, hi);

	const forecast: ForecastPoint[] = [];
	for (let n = 1; n <= FORECAST_DAYS; n++) {
		forecast.push({
			day: addDays(last.day, n),
			center: Math.min(CLAMP_MAX, Math.round(lastRatio + centerDelta * n)),
			low: Math.min(CLAMP_MAX, Math.round(lastRatio + lowDelta * n)),
			high: Math.min(CLAMP_MAX, Math.round(lastRatio + highDelta * n)),
		});
	}

	const premise = `若维持近 ${history.length} 天实际节奏（日均 ${avg >= 0 ? "+" : ""}${avg.toFixed(1)} 个百分点/天），`
		+ `未来 ${FORECAST_DAYS} 天可能落在所示区间；这是条件推断，不是承诺，实际取决于你是否继续整理。`;

	return { history, forecast, insufficient: false, premise, dailyDelta: Math.round(avg * 10) / 10 };
}

/** 生成今日快照点；调用方负责持久化。ratio 由 curationQuality 口径给出。 */
export function makeTodayPoint(readRatio: number, readTotal: number, total: number, today: string): ProgressPoint {
	return {
		day: today,
		ratio: Math.max(0, Math.min(CLAMP_MAX, Math.round(readRatio))),
		readTotal: Math.max(0, readTotal),
		total: Math.max(0, total),
	};
}
