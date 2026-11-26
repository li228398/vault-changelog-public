// VC-31（2026-11-12）：暂存区勾选口径，抽成纯函数便于回归。
// 背景：state.excluded 是「上次未勾选」的落盘结果，移动端实测里有 520 项全在 excluded，
// 旧 toggleAll 又拿它过滤本次「全选」，于是点过一次「全不选」后永远勾不回来。

/** 「全选」= 勾选当前全部可导出项。刻意不读 excluded：全选是覆盖旧选择的显式意图。 */
export function resolveSelectAll<T extends { path: string }>(exportable: T[]): Set<string> {
	return new Set(exportable.map((item) => item.path));
}

/** 落盘口径：未勾选的项（含不可导出的已删除项）写回 excluded。 */
export function computeExcluded<T extends { path: string }>(
	items: T[],
	selected: ReadonlySet<string>,
): string[] {
	return items.map((item) => item.path).filter((p) => !selected.has(p));
}

/** VC-30：已勾选卡「picked/total」的展示口径，大数可传入缩写器（如 fmtCount）。 */
export function formatPicked(
	picked: number,
	total: number,
	fmt: (n: number) => string = String,
): string {
	if (!total) return "—";
	return `${fmt(picked)}/${fmt(total)}`;
}

/**
 * P0 修复（2026-11-13）：已勾选显示口径。
 * 旧实现分子 = selected 命中数、分母 = items.length（含已删除项），
 * 但「全选」只选可导出项 → 点完永远显示 M<N，自相矛盾。
 * 这里分子分母都只看可导出项（status !== "deleted"），与 exportableItems 同口径。
 */
export function pickedStat<T extends { path: string; status: string }>(
	items: T[],
	selected: ReadonlySet<string>,
	fmt: (n: number) => string = String,
): { picked: number; total: number; text: string; title: string } {
	const exportable = items.filter((i) => i.status !== "deleted");
	const picked = exportable.filter((i) => selected.has(i.path)).length;
	return {
		picked,
		total: exportable.length,
		text: formatPicked(picked, exportable.length, fmt),
		title: exportable.length ? `${picked}/${exportable.length}` : "暂无暂存项",
	};
}
