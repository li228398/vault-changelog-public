/**
 * E-2b（2026-12-06）：展示/高频路径的规模护栏。
 *
 * 变更标记 `computeAddedRanges` 每次编辑都会跑，超大文档必须先判规模再决定要不要 diff；
 * 合并预演同样不能对两篇长文直接跑逐行 diff。这里锁住三条口径：
 *  1. 超过 CHANGE_MARKS_MAX_LINES → 返回空数组（等同「没有基线」，不画半截标记）；
 *  2. 正好在阈值以内 → 正常出区间（护栏不能误伤正常文档）；
 *  3. 概览口径用 estimateLineChanges，是 O(n+m)，在超大输入上也能立刻返回。
 */
import { computeAddedRanges } from "../core/change-marks";
import { CHANGE_MARKS_MAX_LINES, MERGE_DIFF_MAX_LINES, estimateLineChanges } from "../backends/diff-guards";

function bigDoc(n: number, tail = ""): string {
	const lines: string[] = [];
	for (let i = 0; i < n; i++) lines.push(`第 ${i} 行内容`);
	return lines.join("\n") + tail;
}

describe("E-2b 规模护栏", () => {
	it("超过阈值：变更标记直接返回空（不做 diff）", () => {
		const base = bigDoc(CHANGE_MARKS_MAX_LINES + 1);
		const cur = base + "\n新加一行";
		expect(computeAddedRanges(base, cur, CHANGE_MARKS_MAX_LINES + 2)).toEqual([]);
	});

	it("阈值以内：照常出区间，护栏不误伤", () => {
		const base = bigDoc(200);
		const cur = base + "\n新加一行";
		const ranges = computeAddedRanges(base, cur, 201);
		expect(ranges.length).toBeGreaterThan(0);
		expect(ranges[ranges.length - 1].end).toBe(200);
	});

	it("合并概览：estimateLineChanges 在超大输入上是线性且计数合理", () => {
		const a = bigDoc(MERGE_DIFF_MAX_LINES);
		const b = a + "\n只在新份里的一行";
		const est = estimateLineChanges(a, b);
		expect(est.addedLines).toBe(1);
		expect(est.removedLines).toBe(0);
	});
});
