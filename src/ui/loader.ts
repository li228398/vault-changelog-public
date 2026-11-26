// 视图共享数据加载：从 ChangeSource 取数并套用中央 store 过滤。
// 三个视图（panel / dashboard / explorer）统一走这里，保证口径一致。

import type { ChangeStatus, DayEntry, FileChange } from "../models";
import type { ChangeSource } from "../models";
import type { ChangelogState } from "../store";

export interface MonthData {
	entries: DayEntry[];
	changes: FileChange[];
	workingCount: number;
}

export async function loadMonth(
	src: ChangeSource | null,
	state: ChangelogState,
): Promise<MonthData> {
	if (!src) {
		return { entries: [], changes: [], workingCount: 0 };
	}
	const entries = await src.getMonthEntries(state.selectedMonth);
	const changes = await src.getFileChanges({
		month: state.selectedMonth,
		day: state.dayFilter,
		statuses: state.statusFilter,
	});
	const workingCount = src.getWorkingCount ? await src.getWorkingCount() : 0;
	return { entries, changes, workingCount };
}

export function monthLabel(month: string): string {
	const [y, m] = month.split("-").map(Number);
	return `${y} 年 ${m} 月`;
}

export function shiftMonth(month: string, delta: number): string {
	const [y, m] = month.split("-").map(Number);
	const d = new Date(y, m - 1 + delta, 1);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export function statusLabel(s: ChangeStatus): string {
	return s === "added" ? "新增" : s === "modified" ? "修改" : "删除";
}
