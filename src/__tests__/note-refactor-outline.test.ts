/**
 * 笔记重构（大纲视图）核心逻辑验证：区间计算 + 嵌套去重 + 按等级批量 + 预览数据。
 * 覆盖「勾选父标题会联动包含子章节」带来的去重需求，避免父子树重复删除子标题。
 */
import { computeOutlineRanges, byLevelRanges, previewItems } from "../commands/note-refactor-core";

const doc = `# A
intro
## B
b1
### C
c1
## D
d1
# E
e1`;
const lines = doc.split("\n");
// 标题：A(H1,0) B(H2,2) C(H3,4) D(H2,6) E(H1,8)

describe("computeOutlineRanges · 子树模式", () => {
	it("勾选父 A + 子 C，子区间被父子树包含 → 只保留父（去重嵌套）", () => {
		const ranges = computeOutlineRanges(
			lines,
			[
				{ startLine: 0, level: 1, text: "A" },
				{ startLine: 4, level: 3, text: "C" },
			],
			"subtree",
		);
		expect(ranges).toHaveLength(1);
		expect(ranges[0]).toMatchObject({ start: 0, end: 8, title: "A" });
	});

	it("只勾选子 C → 仅其自身子树（不含父）", () => {
		const ranges = computeOutlineRanges(lines, [{ startLine: 4, level: 3, text: "C" }], "subtree");
		expect(ranges).toHaveLength(1);
		expect(ranges[0]).toMatchObject({ start: 4, end: 6 });
	});

	it("勾选两个无包含关系的 B、D → 两段都在", () => {
		const ranges = computeOutlineRanges(
			lines,
			[
				{ startLine: 2, level: 2, text: "B" },
				{ startLine: 6, level: 2, text: "D" },
			],
			"subtree",
		);
		expect(ranges).toHaveLength(2);
		expect(ranges.map((r) => r.title).sort()).toEqual(["B", "D"]);
	});
});

describe("computeOutlineRanges · 标题及以下（到文末）", () => {
	it("勾选父 A + 子 C，子被父（到文末）包含 → 只保留父", () => {
		const ranges = computeOutlineRanges(
			lines,
			[
				{ startLine: 0, level: 1, text: "A" },
				{ startLine: 4, level: 3, text: "C" },
			],
			"headingBelow",
		);
		expect(ranges).toHaveLength(1);
		expect(ranges[0]).toMatchObject({ start: 0, end: lines.length });
	});
});

describe("byLevelRanges · 按大纲等级批量", () => {
	it("H2 返回 B、D 两段子树", () => {
		const ranges = byLevelRanges(lines, 2);
		expect(ranges.map((r) => r.title)).toEqual(["B", "D"]);
		expect(ranges[0]).toMatchObject({ start: 2, end: 6 });
		expect(ranges[1]).toMatchObject({ start: 6, end: 8 });
	});

	it("H1 返回 A、E 两段（各自到下一个同级/文末）", () => {
		const ranges = byLevelRanges(lines, 1);
		expect(ranges.map((r) => r.title)).toEqual(["A", "E"]);
		expect(ranges[0].end).toBe(8); // A 到 E 之前
		expect(ranges[1].end).toBe(lines.length); // E 到文末
	});
});

describe("previewItems · 预览数据", () => {
	it("行号转 1-based、含字符数", () => {
		const items = previewItems(byLevelRanges(lines, 2));
		expect(items[0]).toMatchObject({ title: "B", from: 3, to: 6 });
		expect(items[0].from).toBe(3); // 第 3 行（1-based）
		expect(items[0].to).toBe(6);
		const expectedChars = lines.slice(2, 6).join("\n").length;
		expect(items[0].chars).toBe(expectedChars);
	});
});
