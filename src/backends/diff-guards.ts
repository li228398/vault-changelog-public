// Large-file diff guards, kept in a separate module so the hot save path (finishRecord) can fall
// back to an O(n+m) approximation instead of the exact O(n*m) line LCS in diff.ts.
// Only the added/removed line COUNTS are needed for version metadata; the on-demand history
// Modal keeps using the exact algorithm from diff.ts.

/** Split text into lines, normalizing \r\n. Local copy to keep this module dependency-free. */
function splitLines(s: string): string[] {
	if (s === "") return [];
	return s.replace(/\r\n/g, "\n").split("\n");
}

/** Count lines (after \r\n normalization) without allocating the full split array when only the count is needed. */
export function countLines(s: string): number {
	if (s === "") return 0;
	let n = 1;
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c === 10) n++; // \n separates lines
		else if (c === 13) {
			// \r may precede \n; count \r only when not followed by \n
			if (s.charCodeAt(i + 1) !== 10) n++;
		}
	}
	return n;
}

/**
 * Above this many total lines (old + new), `finishRecord` switches from the exact O(n*m) line LCS
 * to the O(n+m) {@link estimateLineChanges} fallback, so saving a very large note never freezes the UI.
 */
export const LARGE_FILE_LINES = 10000;

/**
 * 单文件历史弹窗的规模护栏（V5 2026-10-14 统一）：超过字符数或行数的文件改走纯文本行 diff，
 * 避免 LCS 卡顿。原散落在 `file-history-modal.ts` 的魔法数 200000 / 4000，现集中到此作为唯一常量源。
 */
export const HISTORY_DIFF_MAX_CHARS = 200_000;
export const HISTORY_DIFF_MAX_LINES = 4000;

/**
 * 全量仓库 Diff 的结构化 diff 护栏（V5 2026-10-14 统一）：对应 `diff.ts` 两处复杂度硬伤
 * （行数乘积 = Pass1 的 n×m DP 表；字符数和 = Pass2 tokenize 的实参爆炸）。
 * 原散落在 `repo-diff.ts` 的本地常量 `DIFF_MAX_CELLS` / `DIFF_MAX_CHARS`，现统一到此。
 */
export const REPO_DIFF_MAX_CELLS = 4_000_000;
export const REPO_DIFF_MAX_CHARS = 80_000;

/**
 * E-2b（2026-12-06）：合并重复（merge-duplicates-modal）预演的规模护栏。
 * 上方所有护栏都只覆盖「看历史版本 / 全库 Diff」，合并预演这一侧一直是无守卫的
 * `diffLinesStructured(保留份全文, 合并后全文)` —— 两篇长笔记合并就是双重长文本比对。
 * 超过即不跑逐行 diff，只给 O(n+m) 的增删行数概览 + 一行说明（合并本身不受影响）。
 */
export const MERGE_DIFF_MAX_LINES = 6000;

/**
 * E-2b（2026-12-06）：编辑器变更标记（core/change-marks 的 computeAddedRanges）的规模护栏。
 * 这条路径**每次编辑器输入都会跑**（change-ruler / editor-diff 共用），是真正的高频热路径。
 * 超过即不做逐行 diff、不画标记 —— 与「没有基线」时的既有表现一致，不引入新的半截标记。
 */
export const CHANGE_MARKS_MAX_LINES = 10000;

/**
 * Approximate added/removed line counts in O(n+m) using a line-hash multiset.
 * Used as a fallback for very large files where the exact LCS would be too slow.
 * It ignores reordering and treats content-identical lines as common, so the result is an
 * approximation (a lower bound on true change volume) but stable and cheap.
 */
export function estimateLineChanges(
	oldText: string,
	nextText: string,
): { addedLines: number; removedLines: number } {
	const a = splitLines(oldText);
	const b = splitLines(nextText);
	const n = a.length;
	const m = b.length;
	const oldH = new Map<string, number>();
	for (const line of a) oldH.set(line, (oldH.get(line) ?? 0) + 1);
	let common = 0;
	for (const line of b) {
		const c = oldH.get(line) ?? 0;
		if (c > 0) {
			common++;
			oldH.set(line, c - 1);
		}
	}
	return { addedLines: m - common, removedLines: n - common };
}
