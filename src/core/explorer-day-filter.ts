// VC-14（2026-11-12）：变动浏览器「按日」模式的可见性判据。
// 用户原话：「按日时点击展开全部会默认显示全部文件夹全部文件而不是当日变动的」。
// 无论树里是否混入别的日期 / 仓库骨架节点，按日渲染只放行当天有变动的节点。

export interface DayNodeLike {
	file?: { timestamp?: string } | null;
	unchanged?: boolean;
	agg?: { files?: number } | null;
}

export function isDayVisible(node: DayNodeLike, dayFilter: string): boolean {
	if (!dayFilter) return true;
	if (node.file) {
		return !node.unchanged && (node.file.timestamp ?? "").slice(0, 10) === dayFilter;
	}
	// 文件夹：computeAgg 已按天聚合，files>0 才说明子树里当天有变动
	return (node.agg?.files ?? 0) > 0;
}
