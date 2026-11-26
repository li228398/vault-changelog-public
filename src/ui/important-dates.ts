/**
 * 重要日期备注：纯函数（不含 DOM），便于单测与跨视图复用。
 *
 * 设计：
 *  - 一条 ImportantDate 描述一段日期（start 必填；end 缺省 = 该日期起之后全部命中）。
 *  - 「命中」按文件**创建日**（与「按日期」树按创建时间分桶的口径一致）判断，落在 [start, end] 内即命中。
 *  - 每条重要日期分配一个稳定颜色（调色板按在列表中的下标取），用于「按日期」树里的彩色竖条，
 *    刻意避开苔藓绿（品牌）与琥珀（收藏 ★），避免语义冲突。
 *  - 活跃度 = 总文件 / 活跃文件（用户定义的口径）；「活跃文件」= 该批次文件中 mtime 在近
 *    ACTIVE_WINDOW_DAYS 天内有过修改的。本插件没有现成的「冷热文件」数据集，故用 mtime 窗口作代理。
 */

import type { ImportantDate } from "../settings";

/** 命中竖条调色板（避开 --vc-moss / --vc-amber） */
export const DATE_MARK_PALETTE = [
	"#e0556b", // 玫红
	"#5b8def", // 蓝
	"#3aab7b", // 青绿
	"#d98a2b", // 橙
	"#9b5de5", // 紫
	"#1aa3b5", // 蓝绿
	"#c2569b", // 品红
	"#7a8c2b", // 橄榄
];

/** 按下标取颜色（超出则循环） */
export function colorForIndex(i: number): string {
	return DATE_MARK_PALETTE[((i % DATE_MARK_PALETTE.length) + DATE_MARK_PALETTE.length) % DATE_MARK_PALETTE.length];
}

export interface DateRange {
	/** 含当天 00:00 */
	startMs: number;
	/** 含当天 23:59:59.999；缺省 end 时为正无穷（该日期起之后全部命中） */
	endMs: number;
}

function startOfDay(s: string): number {
	const dt = new Date(`${s}T00:00:00`);
	return isNaN(dt.getTime()) ? 0 : dt.getTime();
}
function endOfDay(s: string): number {
	const dt = new Date(`${s}T23:59:59.999`);
	return isNaN(dt.getTime()) ? 0 : dt.getTime();
}

/** 把一条 ImportantDate 解析成 [startMs, endMs] 区间；起>止等非法输入会被后续命中逻辑自然忽略。 */
export function rangeOf(d: ImportantDate): DateRange {
	return {
		startMs: startOfDay(d.start),
		endMs: d.end ? endOfDay(d.end) : Number.POSITIVE_INFINITY,
	};
}

/** 命中第一条重要日期（按 settings 顺序）；都不命中返回 null。 */
export function matchImportant(createdAtMs: number, dates: ImportantDate[]): ImportantDate | null {
	for (const d of dates) {
		const { startMs, endMs } = rangeOf(d);
		if (createdAtMs >= startMs && createdAtMs <= endMs) return d;
	}
	return null;
}

/** 活跃窗口：mtime 在最近这么多天内算「活跃」。 */
export const ACTIVE_WINDOW_DAYS = 90;

/**
 * 活跃度 = 总文件 / 活跃文件（用户定义的口径；值越大越「休眠」）。
 * 活跃文件为 0 时返回 +Infinity（展示为 ∞）；总文件也为 0 时返回 0。
 */
export function activityRatio(total: number, active: number): number {
	if (total === 0) return 0;
	return active > 0 ? total / active : Number.POSITIVE_INFINITY;
}
