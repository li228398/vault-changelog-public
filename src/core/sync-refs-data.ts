// 同步块管理视图的**纯数据层**：把 BlockRefIndex 汇总成「基准清单 + 失效引用 + 概览」。
//
// 刻意不 import obsidian —— 全部可单测；IO 与 UI 在 views/sync-refs-view.ts。
// 口径说明：
//   · 概览统计（total/refs/broken/files）始终是**全库口径**，不随搜索/过滤变化；
//   · 「有效引用」= 指向仍存在基准的引用；失效引用单列在 broken，不计入 refs。
import {
	blockSummary,
	matchBlockRefs,
	type BlockRefIndex,
	type BlockRefInfo,
	type BlockRefUse,
} from "./block-ref";

export interface SyncRefItem {
	info: BlockRefInfo;
	/** 引用该基准的地方（反向索引快照）。 */
	uses: BlockRefUse[];
	count: number;
	/** 卡片正文预览（blockSummary，≤40 字）。 */
	summary: string;
}

/** 失效引用：引用里的锚点在索引中已不存在。 */
export type BrokenRef = BlockRefUse;

export interface SyncRefStats {
	/** 基准总数。 */
	total: number;
	/** 有效引用总数。 */
	refs: number;
	/** 失效引用数。 */
	broken: number;
	/** 基准所在文件去重数。 */
	files: number;
}

export type SyncRefKind = "all" | "highlight" | "generic";
export type SyncRefSort = "refs" | "mtime" | "file" | "theme";

export interface SyncRefOptions {
	query?: string;
	kind?: SyncRefKind;
	sort?: SyncRefSort;
}

export interface SyncRefData {
	/** 过滤 + 排序后的基准清单。 */
	items: SyncRefItem[];
	/** 全库失效引用（已按文件、行号排序）。 */
	broken: BrokenRef[];
	/** 全库概览。 */
	stats: SyncRefStats;
	/** 概览图表数据（来源构成 / Top 文件 / 近 30 天分布）。 */
	charts: SyncRefCharts;
}

export interface SyncRefCharts {
	byKind: { highlight: number; generic: number };
	/** 按文件聚合的基准数，降序，最多 5 条。 */
	topFiles: { file: string; count: number }[];
	/** 近 30 天（含今天）每天的基准数，旧 → 新。 */
	daily: { date: string; count: number }[];
}

/** 概览统计（全库口径，不随过滤/搜索变化）。 */
export function computeSyncRefStats(index: BlockRefIndex): SyncRefStats {
	const all = index.all();
	let refs = 0;
	for (const info of all) refs += index.refCount(info.anchor);
	return {
		total: all.length,
		refs,
		broken: index.orphanUses().length,
		files: new Set(all.map((i) => i.file)).size,
	};
}

/**
 * 搜索：正文/主题/标签走 matchBlockRefs（子串优先 + bigram 模糊），
 * 另外补文件名与锚点子串 —— 这两项 matchBlockRefs 的 haystack 里没有。
 */
function filterByQuery(items: BlockRefInfo[], q: string): BlockRefInfo[] {
	if (!q) return items;
	const fuzzy = new Set(matchBlockRefs(items, q, items.length).map((i) => i.anchor));
	return items.filter(
		(i) =>
			fuzzy.has(i.anchor) ||
			i.file.toLowerCase().includes(q) ||
			i.anchor.toLowerCase().includes(q),
	);
}

function sortItems(items: SyncRefItem[], sort: SyncRefSort): SyncRefItem[] {
	const copy = [...items];
	copy.sort((a, b) => {
		switch (sort) {
			case "mtime":
				return (
					b.info.mtime - a.info.mtime ||
					a.info.file.localeCompare(b.info.file) ||
					a.info.line - b.info.line
				);
			case "file":
				return a.info.file.localeCompare(b.info.file) || a.info.line - b.info.line;
			case "theme": {
				// 空主题排最后，避免一堆 `普通段落` 顶在最前
				const at = a.info.theme || "\uffff";
				const bt = b.info.theme || "\uffff";
				return (
					at.localeCompare(bt) ||
					b.count - a.count ||
					a.info.file.localeCompare(b.info.file)
				);
			}
			case "refs":
			default:
				return (
					b.count - a.count ||
					b.info.mtime - a.info.mtime ||
					a.info.file.localeCompare(b.info.file)
				);
		}
	});
	return copy;
}

/** 构建视图数据：过滤 → 排序 → 附概览与失效清单。 */
export function buildSyncRefData(index: BlockRefIndex, opts: SyncRefOptions = {}): SyncRefData {
	const kind: SyncRefKind = opts.kind ?? "all";
	const sort: SyncRefSort = opts.sort ?? "refs";
	const q = (opts.query ?? "").trim().toLowerCase();

	let infos = index.all();
	if (kind !== "all") infos = infos.filter((i) => i.kind === kind);
	infos = filterByQuery(infos, q);

	const items: SyncRefItem[] = infos.map((info) => ({
		info,
		uses: index.refsOf(info.anchor),
		count: index.refCount(info.anchor),
		summary: blockSummary(info),
	}));

	const broken = index
		.orphanUses()
		.slice()
		.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);

	return {
		items: sortItems(items, sort),
		broken,
		stats: computeSyncRefStats(index),
		charts: computeSyncRefCharts(index),
	};
}

function dayKey(d: Date): string {
	const m = String(d.getMonth() + 1).padStart(2, "0");
	const day = String(d.getDate()).padStart(2, "0");
	return `${d.getFullYear()}-${m}-${day}`;
}

/** 概览图表数据（全库口径，不受搜索/过滤影响）。 */
export function computeSyncRefCharts(index: BlockRefIndex): SyncRefCharts {
	const all = index.all();
	const byKind = { highlight: 0, generic: 0 };
	const fileCount = new Map<string, number>();

	const now = new Date();
	const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29);
	const dayMap = new Map<string, number>();
	for (let i = 0; i < 30; i++) {
		const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
		dayMap.set(dayKey(d), 0);
	}

	for (const info of all) {
		if (info.kind === "highlight") byKind.highlight += 1;
		else byKind.generic += 1;
		fileCount.set(info.file, (fileCount.get(info.file) ?? 0) + 1);
		const key = dayKey(new Date(info.mtime));
		if (dayMap.has(key)) dayMap.set(key, (dayMap.get(key) ?? 0) + 1);
	}

	const topFiles = Array.from(fileCount.entries())
		.map(([file, count]) => ({ file, count }))
		.sort((a, b) => b.count - a.count || a.file.localeCompare(b.file))
		.slice(0, 5);

	return {
		byKind,
		topFiles,
		daily: Array.from(dayMap.entries()).map(([date, count]) => ({ date, count })),
	};
}
