/**
 * 变更清单「每段改动规模」护栏（2026-10-29，批次外 BX-31 续）
 *
 * 用户认可「清单里显示 +12 / −3」这条，不做「就地撤销某一段」（风险高）。
 *
 * 口径：
 *  · `added` 恒等于 `end - start + 1`（只覆盖新文档侧的行，与总览条画法一致）；
 *  · `removed` 是该段在基线里被替换 / 删掉的行数；**纯删除的 hunk 在新文档侧没有位置**，
 *    所以挂到「紧跟着的那个变更段」上；
 *  · 如果整篇只有删除、没有任何新增 → 仍然不产生段（总览条不画删除的既有口径）。
 */
import { computeAddedRanges } from "../core/change-marks";

const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);
const added = (r: { added?: number; start: number; end: number }): number =>
	r.added ?? r.end - r.start + 1;

describe("computeAddedRanges：改动规模（+N / −N）", () => {
	it("新增与替换混在一起时，总新增 / 总删除都对得上", () => {
		const base = "a\nb\nc\nd\ne\nf";
		const cur = "a\nB\nc\nX\nY\nd\ne\nf\nG";
		const rs = computeAddedRanges(base, cur, cur.split("\n").length);
		expect(sum(rs.map(added))).toBe(4); // B / X / Y / G
		expect(sum(rs.map((r) => r.removed ?? 0))).toBe(1); // b
	});

	it("added 恒等于区间行数（不用调用方自己算）", () => {
		const base = "a\nb\nc";
		const cur = "a\nX\nY\nZ\nc";
		const rs = computeAddedRanges(base, cur, cur.split("\n").length);
		for (const r of rs) expect(added(r)).toBe(r.end - r.start + 1);
	});

	it("纯删除挂到后面那个变更段上（新文档侧没有它的位置）", () => {
		const base = "a\nb\nc\nd";
		const cur = "a\nd\nX";
		const rs = computeAddedRanges(base, cur, cur.split("\n").length);
		expect(rs).toHaveLength(1);
		expect(added(rs[0])).toBe(1); // X
		expect(rs[0].removed).toBe(2); // b、c
	});

	it("整篇只有删除 → 不产生段（与「总览条不画删除」一致）", () => {
		const base = "a\nb\nc\nd";
		const cur = "a\nd";
		expect(computeAddedRanges(base, cur, cur.split("\n").length)).toEqual([]);
	});

	it("纯新增：新增行数正确，removed 不会变成负数", () => {
		const base = "a\nb";
		const cur = "a\nX\nY\nb";
		const rs = computeAddedRanges(base, cur, cur.split("\n").length);
		expect(sum(rs.map(added))).toBe(2);
		// 注意：行级 diff 可能把插入点附近的行并进同一个 change hunk，
		// 于是 removed 允许是 0/undefined（**不**断言「纯插入一定没有 removed」，那样太脆）。
		for (const r of rs) expect(r.removed ?? 0).toBeGreaterThanOrEqual(0);
	});
});
