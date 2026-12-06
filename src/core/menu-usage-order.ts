/**
 * VC-R6 功能菜单按真实使用频次重排（2026-11-26）
 * ------------------------------------------------------------
 * 纯函数、零 Obsidian 依赖：把 VIEW 列表按 usage-log 排行重排，
 * 只动「组内顺序」，不改分组、不改置顶、不改视图总数。
 * 策略：有记录的按 (次数降, 最近降) 排在前；没记录（冷门）保持原相对顺序垫后，
 * 避免一个没用过的入口被排到常用区首位（冷启动不误导）。
 */
import type { UsageRank } from "./usage-log";

export interface RankableView {
	type: string;
}

/**
 * 按使用排行重排视图列表。
 * @param views 原顺序视图（同组内）
 * @param ranks rankUsage() 的输出（key 形如 "view:<type>"）
 * @param keyOf 由视图取 usage key，默认 `view:${type}`，注入便于单测 / 口径统一
 */
export function orderViewsByUsage<T extends RankableView>(
	views: T[],
	ranks: UsageRank[],
	keyOf: (view: T) => string = (v) => `view:${v.type}`,
): T[] {
	if (ranks.length === 0) return views.slice();
	const rankByKey = new Map(ranks.map((r, i) => [r.key, { count: r.count, lastAt: r.lastAt, i }]));
	const scored = views.map((v, idx) => ({ v, idx, r: rankByKey.get(keyOf(v)) }));
	scored.sort((a, b) => {
		if (a.r && b.r) return b.r.count - a.r.count || (a.r.lastAt < b.r.lastAt ? 1 : a.r.lastAt > b.r.lastAt ? -1 : 0) || a.idx - b.idx;
		if (a.r) return -1;
		if (b.r) return 1;
		return a.idx - b.idx; // 从未用过：保持原相对顺序
	});
	return scored.map((x) => x.v);
}
