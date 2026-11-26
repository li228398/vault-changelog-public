/**
 * 编辑器「变更总览条」的纯计算单测（不依赖 Obsidian / CodeMirror 运行环境）。
 * 覆盖：无变化、末尾新增、中间插入、纯删除不标记、单行修改、多处改动、连续行合并、行号夹紧。
 */

import { computeAddedRanges } from "../core/change-marks";

/**
 * 只比较「区间 + dup」的视图。
 *
 * 2026-10-29 给 MarkRange 加了 `added` / `removed`（变更清单要显示 +N / −N），
 * 老的 13 条用例只关心位置与 dup，不该因为多两个字段就红；规模口径由
 * `s6-change-diff-summary.test.ts` 单独覆盖。
 */
const spans = (
	b: string,
	c: string,
	lines: number,
): Array<{ start: number; end: number; dup?: boolean }> =>
	computeAddedRanges(b, c, lines).map((r) => ({
		start: r.start,
		end: r.end,
		...(r.dup ? { dup: true as const } : {}),
	}));

describe("computeAddedRanges", () => {
	it("内容无变化时不产生任何标记", () => {
		const base = "a\nb\nc";
		expect(spans(base, base, 3)).toEqual([]);
	});

	it("末尾新增两行合并为一个区间", () => {
		expect(spans("a\nb\nc", "a\nb\nc\nd\ne", 5)).toEqual([
			{ start: 3, end: 4 },
		]);
	});

	it("中间插入一行，行号正确", () => {
		expect(spans("a\nb\nc", "a\nx\nb\nc", 4)).toEqual([
			{ start: 1, end: 1 },
		]);
	});

	it("连续插入多行合并为一个区间（减少 DOM 节点）", () => {
		expect(spans("a\nb", "a\nx\ny\nz\nb", 5)).toEqual([
			{ start: 1, end: 3 },
		]);
	});

	it("纯删除不产生任何标记（删除行在当前文档没有位置）", () => {
		expect(spans("a\nb\nc", "a\nc", 2)).toEqual([]);
	});

	it("删除整段也不标记", () => {
		expect(spans("a\nb\nc\nd", "a", 1)).toEqual([]);
	});

	it("单行修改视为新增，位置为改动后的行", () => {
		expect(spans("a\nb\nc", "a\nB\nc", 3)).toEqual([
			{ start: 1, end: 1 },
		]);
	});

	it("多处不连续改动产生多个区间", () => {
		expect(spans("1\n2\n3\n4\n5", "1\n2x\n3\n4y\n5", 5)).toEqual([
			{ start: 1, end: 1 },
			{ start: 3, end: 3 },
		]);
	});

	it("删除 + 新增同时发生时只标记新增侧", () => {
		// 删掉 b、加上 x/y：新文档里 x,y 位于第 1、2 行
		expect(spans("a\nb\nc", "a\nx\ny\nc", 4)).toEqual([
			{ start: 1, end: 2 },
		]);
	});

	it("行号越界时被夹紧，不抛异常", () => {
		// lines 故意给小，验证不会把越界行写进区间
		const ranges = computeAddedRanges("a\nb\nc", "a\nb\nc\nd\ne\nf", 4);
		for (const r of ranges) {
			expect(r.start).toBeLessThan(4);
			expect(r.end).toBeLessThan(4);
		}
	});

	it("空白基线（全新文件）时整篇都算新增", () => {
		expect(spans("", "a\nb", 2)).toEqual([{ start: 0, end: 1 }]);
	});
});

describe("computeAddedRanges · 重复 / 移动内容检测（dup 标记）", () => {
	it("复制整段到新位置 → 标记 dup:true（琥珀黄）", () => {
		const base = "intro\npara1\npara2";
		const cur = "intro\npara1\npara2\npara1\npara2";
		expect(spans(base, cur, 5)).toEqual([{ start: 3, end: 4, dup: true }]);
	});

	it("整块移动（旧位置删、新位置加同内容，作为整体迁移）→ 新位置标记 dup:true", () => {
		// 连续块整体迁移：基线 [X,Y,a,b] → 当前 [a,b,X,Y]，XY 作为一整块从开头挪到末尾。
		// diff 把它算成「删除 XY + 新增 XY」，新增块逐行命中基线 → dup:true。
		const base = "X\nY\na\nb";
		const cur = "a\nb\nX\nY";
		expect(spans(base, cur, 4)).toEqual([{ start: 2, end: 3, dup: true }]);
	});

	it("交错移动（块在不变行之间位移）当前算法不标记 dup（已知限制）", () => {
		// 基线 [a,X,Y,b] → 当前 [a,b,X,Y]：XY 在不变行 a/b 之间挪位。
		// 此时 diff 把 XY 视作「仍存在于原处」(equal)，只有被挤位的 b 成为新增 → 不判为 dup。
		// 这是行级 LCS 的固有局限，属预期，用此用例锁定该行为不被意外改变。
		const base = "a\nX\nY\nb";
		const cur = "a\nb\nX\nY";
		expect(spans(base, cur, 4)).toEqual([{ start: 1, end: 1 }]);
	});

	it("真·新内容（基线里没有）→ 不标记 dup", () => {
		const base = "a\nb\nc";
		const cur = "a\nb\nc\nx\ny"; // x,y 在基线中不存在
		expect(spans(base, cur, 5)).toEqual([{ start: 3, end: 4 }]);
	});

	it("单行短重复（阈值以下）不误判为 dup", () => {
		const base = "a\nb\nc";
		const cur = "a\nb\nc\nb"; // 复制短行 b，长度不足阈值
		expect(spans(base, cur, 4)).toEqual([{ start: 3, end: 3 }]);
	});

	it("单行长重复（超过阈值）仍标记 dup:true", () => {
		const dupLine = "这是一段足够长的重复句子用来测试阈值是否生效应该超过二十个字符";
		const base = `a\n${dupLine}\nc`;
		const cur = `a\n${dupLine}\nc\n${dupLine}`;
		expect(spans(base, cur, 4)).toEqual([{ start: 3, end: 3, dup: true }]);
	});
});

describe("computeAddedRanges · 行内小改动（mod 标记，2026-11-24）", () => {
	it("只加一个装饰符 → mod:true（黄），不再算整行新增", () => {
		const base = "这是一段比较长的正文内容，用来测试行内小改动";
		const cur = "这是一段比较长的正文内容，用来测试行内小改动！";
		const r = computeAddedRanges(base, cur, 1)[0];
		expect(r?.mod).toBe(true);
		expect(r?.dup).toBeUndefined();
	});

	it("整行换掉但行数不变 → 仍是修改（黄），不是新插入一行", () => {
		const base = "这是一段比较长的正文内容，用来测试行内小改动";
		const cur = "完全不同的一行内容，长度也不一样，用来验证整行替换";
		expect(computeAddedRanges(base, cur, 1)[0]?.mod).toBe(true);
	});

	it("行数变了（1 行变 2 行）→ 按新增（绿），不标 mod", () => {
		const base = "原来只有一行";
		const cur = "原来只有一行\n这是新插入的第二行";
		expect(computeAddedRanges(base, cur, 2)[0]?.mod).toBeUndefined();
	});

	it("修改段与新增段相邻时不合并，颜色含义不被混掉", () => {
		const base = "这是一段比较长的正文内容，用来测试行内小改动\n第二行保持不变";
		const cur =
			"这是一段比较长的正文内容，用来测试行内小改动！\n第二行保持不变\n全新的一行内容";
		const rs = computeAddedRanges(base, cur, 3);
		expect(rs.map((r) => ({ start: r.start, end: r.end, mod: !!r.mod }))).toEqual([
			{ start: 0, end: 0, mod: true },
			{ start: 2, end: 2, mod: false },
		]);
	});
});
