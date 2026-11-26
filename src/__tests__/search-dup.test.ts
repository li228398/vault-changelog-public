import { groupDuplicateMatches, dupHashOf, shingleSimilarity } from "../core/search-dup";

// 两段都明显长于默认下限 20（归一化后只留字母数字，中文全算），避免被阈值过滤
const LONG_A =
	"澳大利亚，亦称澳洲，是位于南半球的一个国家，由澳大利亚大陆、塔斯马尼亚岛等岛屿组成。";
const LONG_B =
	"这是一段完全不同的正文内容，用来验证不同文本不会被误判成同一个重复分组。";

describe("搜索结果内自动标重", () => {
	it("整段相同归为一组（跨结果计数）", () => {
		const inputs = [
			{ index: 0, text: LONG_A },
			{ index: 1, text: LONG_A },
			{ index: 2, text: LONG_A },
			{ index: 3, text: LONG_B },
		];
		const g = groupDuplicateMatches(inputs, { minNormLength: 20 });
		expect(g.get(0)).toEqual([0, 1, 2]);
		expect(g.get(2)).toEqual([0, 1, 2]);
		expect(g.has(3)).toBe(false);
	});

	it("仅局部重叠（整段不同）不误标", () => {
		const inputs = [
			{ index: 0, text: LONG_A + "后缀一" },
			{ index: 1, text: LONG_A + "后缀二" },
		];
		const g = groupDuplicateMatches(inputs, { minNormLength: 20 });
		expect(g.size).toBe(0);
	});

	it("短于下限的不标（阈值防噪，合法同文短引用不误伤）", () => {
		const short = "澳大利亚亦称澳洲";
		const inputs = [
			{ index: 0, text: short },
			{ index: 1, text: short },
		];
		const g = groupDuplicateMatches(inputs, { minNormLength: 20 });
		expect(g.size).toBe(0);
	});

	it("忽略集合里的指纹整组跳过（用户否决权）", () => {
		const hash = dupHashOf(LONG_A);
		const inputs = [
			{ index: 0, text: LONG_A },
			{ index: 1, text: LONG_A },
		];
		const g = groupDuplicateMatches(inputs, { minNormLength: 20, ignored: new Set([hash]) });
		expect(g.size).toBe(0);
	});

	it("标点/空白/大小写差异被归一化消掉，仍判为同组", () => {
		const a = "澳大利亚，亦称澳洲。";
		const b = "澳大利亚 亦称澳洲";
		const inputs = [
			{ index: 0, text: a },
			{ index: 1, text: b },
		];
		const g = groupDuplicateMatches(inputs, { minNormLength: 20 });
		// 去掉标点空白后两段都只剩「澳大利亚亦称澳洲」< 20，故被阈值过滤——验证归一路正确即可
		expect(g.size).toBe(0);
		const g2 = groupDuplicateMatches(inputs, { minNormLength: 5 });
		expect(g2.get(0)).toEqual([0, 1]);
	});

	it("分组与忽略同源：dupHashOf 正是分组算出的指纹", () => {
		const hash = dupHashOf(LONG_A);
		const inputs = [{ index: 0, text: LONG_A }];
		const g = groupDuplicateMatches(inputs, { minNormLength: 20, ignored: new Set([hash]) });
		expect(g.size).toBe(0);
	});
});

// 两段高度相似但非完全相同：末字「放松 / 放肆」只差一个 2-gram（重叠系数 ≈ 0.94）
const SIM_A = "今天天气很好我们去公园散步感觉很放松";
const SIM_B = "今天天气很好我们去公园散步感觉很放肆";

describe("搜索结果内自动标重 · 近重复（相似度聚类）", () => {
	it("nearThreshold 开启时把高相似非完全相同的两段归为一组", () => {
		const inputs = [
			{ index: 0, text: SIM_A },
			{ index: 1, text: SIM_B },
		];
		expect(groupDuplicateMatches(inputs, { minNormLength: 5, nearThreshold: 0.9 }).get(0)).toEqual([0, 1]);
	});
	it("nearThreshold 未开启时近似段不归组（保持精确语义，避免误标）", () => {
		const inputs = [
			{ index: 0, text: SIM_A },
			{ index: 1, text: SIM_B },
		];
		expect(groupDuplicateMatches(inputs, { minNormLength: 5 }).size).toBe(0);
	});
	it("shingleSimilarity：相同=1、无关≈0", () => {
		expect(shingleSimilarity("abc", "abc")).toBe(1);
		expect(shingleSimilarity("abc", "xyz")).toBe(0);
	});
});
