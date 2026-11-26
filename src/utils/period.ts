// 统一「统计周期」抽象：把 month / week / range 三种周期收敛成同一入口，
// 后端负责把 Period 翻译成「要扫哪些 month 桶 + 进一步日期边界」，UI 不再各自拼 selectedMonth + weekFilter。
// 纯函数、无 Obsidian 依赖，便于单测。

import { dateKey, monthKey } from "./date";

/** 统计周期。 */
export type Period =
	| { kind: "month"; key: string } // key: YYYY-MM
	| { kind: "week"; start: string } // start: 周一 YYYY-MM-DD
	| { kind: "range"; from: string; to: string } // from/to: YYYY-MM-DD（含端点）
	| { kind: "day"; day: string }; // day: YYYY-MM-DD（单日）/** 取周一（本地时区）作为某日所在周的起点。 */
export function weekStartOf(dayKey: string): string {
	const d = new Date(dayKey + "T00:00:00");
	const dow = (d.getDay() + 6) % 7; // 周一=0 ... 周日=6
	d.setDate(d.getDate() - dow);
	return dateKey(d);
}

/** 取周日起点 +6 天作为该周终点（本地时区）。 */
export function weekEndOf(startKey: string): string {
	const d = new Date(startKey + "T00:00:00");
	d.setDate(d.getDate() + 6);
	return dateKey(d);
}

export interface PeriodSpan {
	/** 该周期覆盖的自然月桶（YYYY-MM），已去重且升序。 */
	months: string[];
	/** 进一步日期过滤边界（含端点）；month 周期无边界（全月）。 */
	from?: string;
	to?: string;
}

/** 把 Period 翻译成后端取数所需的「月份桶 + 日期边界」。 */
export function periodSpan(p: Period): PeriodSpan {
	switch (p.kind) {
		case "month": {
			return { months: [p.key] };
		}
		case "week": {
			const start = p.start;
			const end = weekEndOf(start);
			return { months: monthsBetween(start, end), from: start, to: end };
		}
		case "range": {
			const { from, to } = normalizeRange(p.from, p.to);
			return { months: monthsBetween(from, to), from, to };
		}
		case "day": {
			return { months: [monthOfDay(p.day)], from: p.day, to: p.day };
		}
	}
}

/** 取某日所在自然月键。 */
export function monthOfDay(dayKey: string): string {
	return monthKey(new Date(dayKey + "T00:00:00"));
}

/** from/to 规范化：保证 from <= to。 */
export function normalizeRange(from: string, to: string): { from: string; to: string } {
	return from <= to ? { from, to } : { from: to, to: from };
}

/** 列举 [from, to] 闭区间内覆盖的所有自然月键（升序去重）。
 *  以「当月第一天」推进，避免用 from 的日（如 27 号）推进时漏掉跨月桶
 *  （07-27 ~ 08-02 的区间，若按 27 号推进会跳过 08 桶）。 */
export function monthsBetween(from: string, to: string): string[] {
	const out = new Set<string>();
	const start = new Date(from + "T00:00:00");
	const end = new Date(to + "T00:00:00");
	// 从 from 所在月的第一天起，逐月 +1 直到 to 所在月，确保两端月份都纳入。
	const d = new Date(start.getFullYear(), start.getMonth(), 1);
	while (d <= end) {
		out.add(monthKey(d));
		d.setMonth(d.getMonth() + 1);
	}
	return Array.from(out).sort();
}
