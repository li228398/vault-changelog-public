// 变更聚合纯函数：收敛散落各处的 reduce / Map 累加样板。
// 仅做数值聚合，不含任何 UI 与业务判定；便于复用与单测。

import type { ChangeStatus, FileChange } from "../models";
import { isMajorChange } from "../ui/classify";

/**
 * 合并同一文件、同一天的多条变更记录为一条。
 *
 * 背景：重命名（文件级事件）与内容变动（修改 / 大改 / 新增 / 删除）在后端各记一条
 * monthIndex 记录，若同一天对某文件既重命名又编辑，会返回两条 → 文档条上同一文件出现两行、
 * 热力图也重复计数。本函数把它们合并成一行，并给出明确优先级与字数汇总。
 *
 * 主胶囊优先级（取“信息量最大”的一枚，避免多胶囊挤在一起）：
 *   删除 > 新增 > 大改(modified) > 重命名 > 润色(modified)
 * 若合并组里含「重命名」但主胶囊是内容级（大改 / 润色），则置位 `renamed` 标记，
 * 由 UI 显示一枚极小的「⇄ 改名」符号，既不丢信息、也不新增一整枚胶囊。
 *
 * 字数汇总：只对内容级记录求和（重命名记录净字数为 0，求和安全），保证净字数 / 增删行不漏不重。
 */
export function mergeSameDayFileChanges(changes: FileChange[]): FileChange[] {
	const groups = new Map<string, FileChange[]>();
	for (const c of changes) {
		const day = (c.timestamp ?? "").slice(0, 10);
		const key = c.path + " " + day;
		let g = groups.get(key);
		if (!g) {
			g = [];
			groups.set(key, g);
		}
		g.push(c);
	}
	const out: FileChange[] = [];
	for (const g of groups.values()) {
		out.push(g.length === 1 ? g[0] : mergeGroup(g));
	}
	out.sort((a, b) => (b.timestamp ?? "").localeCompare(a.timestamp ?? ""));
	return out;
}

function mergeGroup(g: FileChange[]): FileChange {
	const renamed = g.some((c) => c.status === "renamed");
	const hasDeleted = g.some((c) => c.status === "deleted");
	const hasAdded = g.some((c) => c.status === "added");
	// 内容级记录（重命名是路径迁移，本身无字数变化，不计入内容汇总）
	const content = g.filter((c) => c.status !== "renamed");
	const major = content.some((c) => isMajorChange(c));
	// 取时间最新的一条作为主记录（决定 ref / prevTimestamp，使点击定位到最新版本）
	const primary = [...g].sort((a, b) =>
		(b.timestamp ?? "").localeCompare(a.timestamp ?? ""),
	)[0];

	let status: ChangeStatus;
	if (hasDeleted) status = "deleted";
	else if (hasAdded) status = "added";
	else if (major) status = "modified"; // 大改
	else if (renamed) status = "renamed";
	else status = "modified"; // 润色

	let addedLines = 0;
	let removedLines = 0;
	let netWords = 0;
	for (const c of content) {
		addedLines += c.addedLines ?? 0;
		removedLines += c.removedLines ?? 0;
		netWords += c.netWords ?? 0;
	}

	const merged: FileChange = {
		path: primary.path,
		status,
		addedLines,
		removedLines,
		netWords,
		words: primary.words,
		timestamp: primary.timestamp,
		ref: primary.ref,
		renamed: renamed && status !== "renamed", // 仅当主胶囊不是重命名时才额外标「⇄」
	};
	if (primary.prevTimestamp) merged.prevTimestamp = primary.prevTimestamp;
	return merged;
}

/** 净字数求和（netWords 缺省按 0 计）。 */
export function sumNet(changes: FileChange[]): number {
	let s = 0;
	for (const c of changes) {
		// 只累加有限数：`?? 0` 挡不住 NaN（上游把 undefined 当数算就会冒出 NaN，
		// 一路传到 UI 就是「本月 -NaN」，2026-10-23 DOM harness 抓到）。
		const n = c.netWords;
		if (typeof n === "number" && Number.isFinite(n)) s += n;
	}
	return s;
}

/** 数组求和。 */
export function sum(nums: number[]): number {
	let s = 0;
	for (const n of nums) s += n;
	return s;
}

/** 按 key 聚合数值：groupSum(list, keyFn, valFn) → Map<key, 累加值>。 */
export function groupSum<T>(
	items: T[],
	keyFn: (item: T) => string,
	valFn: (item: T) => number,
): Map<string, number> {
	const m = new Map<string, number>();
	for (const it of items) {
		const k = keyFn(it);
		m.set(k, (m.get(k) ?? 0) + valFn(it));
	}
	return m;
}

/** 按 key 计数。 */
export function countBy<T>(items: T[], keyFn: (item: T) => string): Map<string, number> {
	return groupSum(items, keyFn, () => 1);
}

/** 变更日期（YYYY-MM-DD）。timestamp 缺失时返回空串，避免 .slice 崩溃。 */
export function dayOf(c: FileChange): string {
	return (c.timestamp ?? "").slice(0, 10);
}

/** 每日净字数。 */
export function netByDay(changes: FileChange[]): Map<string, number> {
	return groupSum(changes, dayOf, (c) => c.netWords ?? 0);
}

/** 涉及的文档数（去重路径）。 */
export function uniquePaths(changes: FileChange[]): number {
	return new Set(changes.map((c) => c.path)).size;
}

/**
 * 仓库级汇总：各类变动条数 + 涉及文件数 + 净字数。
 * 用于变动面板的「仓库级汇总条」——让用户一眼看到「这是仓库的版本管理」而非单文件工具。
 * 口径说明：按**变动记录条数**计数（同一文件多次变动会各计一次），
 * 与 `files`（去重文件数）区分开，避免把"条数"误读成"文件数"。
 */
export interface RepoSummary {
	added: number;
	modified: number;
	deleted: number;
	/** 重命名 / 移动（路径迁移，内容没动） */
	moved: number;
	/** 有变动的文件数（去重路径） */
	files: number;
	netWords: number;
}

export function repoSummary(changes: FileChange[]): RepoSummary {
	let added = 0;
	let modified = 0;
	let deleted = 0;
	let moved = 0;
	for (const c of changes) {
		if (c.status === "added") added++;
		else if (c.status === "deleted") deleted++;
		else if (c.status === "renamed") moved++;
		else modified++;
	}
	return {
		added,
		modified,
		deleted,
		moved,
		files: uniquePaths(changes),
		netWords: sumNet(changes),
	};
}

/** 取 Map 中值最大的前 n 项（降序）。 */
export function topEntries(m: Map<string, number>, n: number): [string, number][] {
	return Array.from(m.entries())
		.sort((a, b) => b[1] - a[1])
		.slice(0, n);
}

/** 按绝对值取前 n 项（降序），用于「变化最大」类排序。 */
export function topByAbs(m: Map<string, number>, n: number): [string, number][] {
	return Array.from(m.entries())
		.sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
		.slice(0, n);
}
