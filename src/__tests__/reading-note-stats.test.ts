// 阅读详情（2026-12-02）批注统计口径护栏：划线 ×1 + 高亮块 ×3。
// 口径是用户拍板的，改动必须让它变红——所以这里把权重常量也一起断死。

import {
	DENSITY_FULL_WEIGHT,
	HIGHLIGHT_WEIGHT,
	UNDERLINE_WEIGHT,
	countAnnotation,
	densityRatio,
} from "../core/reading-note-stats";

const BLOCK = (id: string) => [`> [!note] 一块`, `> 正文内容`, `^${id}`].join("\n");

describe("阅读详情 · 批注统计（划线 ×1 + 高亮块 ×3）", () => {
	test("权重常量就是用户口径：划线 1、高亮块 3", () => {
		expect(UNDERLINE_WEIGHT).toBe(1);
		expect(HIGHLIGHT_WEIGHT).toBe(3);
	});

	test("划线按 <u> 计条数，高亮块按行级 ^hl- 锚点计块数", () => {
		const md = [
			"正文里有 <u>一处划线</u>，还有 <u>另一处</u>。",
			BLOCK("hl-aaa111"),
			"",
			BLOCK("hl-bbb222"),
		].join("\n");
		const s = countAnnotation(md, 4000);
		expect(s.underlines).toBe(2);
		expect(s.highlights).toBe(2);
		expect(s.weight).toBe(2 * 1 + 2 * 3);
		// 每千字权重 = 8 / 4000 * 1000 = 2
		expect(s.perKilo).toBe(2);
	});

	test("行内引用 [[笔记#^hl-x]] 不算本文件的块（否则自引用会虚高）", () => {
		const md = ["见 [[别的笔记#^hl-zzz999]]", BLOCK("hl-aaa111")].join("\n");
		const s = countAnnotation(md, 0);
		expect(s.highlights).toBe(1);
		expect(s.underlines).toBe(0);
	});

	test("代码块里的 <u> 与 ^hl- 都不算（沿用 underline.ts 的屏蔽区规则）", () => {
		const md = ["```", "<u>不是划线</u>", "^hl-fakefake", "```"].join("\n");
		const s = countAnnotation(md, 100);
		expect(s.underlines).toBe(0);
		expect(s.highlights).toBe(0);
		expect(s.weight).toBe(0);
		expect(s.perKilo).toBe(0);
	});

	test("字数为 0 时不给每千字密度（不出现 Infinity/NaN）", () => {
		const s = countAnnotation("<u>一条</u>", 0);
		expect(s.weight).toBe(1);
		expect(s.perKilo).toBe(0);
	});

	test("密度条：0 空、到满格阈值顶格、超过仍顶格", () => {
		expect(densityRatio(0)).toBe(0);
		expect(densityRatio(DENSITY_FULL_WEIGHT / 2)).toBeCloseTo(0.5, 5);
		expect(densityRatio(DENSITY_FULL_WEIGHT)).toBe(1);
		expect(densityRatio(DENSITY_FULL_WEIGHT * 5)).toBe(1);
	});
});
