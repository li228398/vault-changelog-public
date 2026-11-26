/**
 * 高级搜索 · 文档相关度打分护栏（2026-10-31）。
 *
 * 用户诉求「简单的相关性搜索」落在这里：命中次数 + 标题命中。
 * 守住三条：
 *  ① 命中次数用**对数** —— 长文反复提同一个词，不能靠篇幅刷分；
 *  ② 标题命中单独加权，且是常量（便于将来调档）；
 *  ③ 0 次命中 = 0 分（不因对数变负，也不给"没命中"的文件送分）。
 */
import { scoreDoc, TITLE_HIT_BONUS } from "../core/search-score";

describe("scoreDoc 文档相关度", () => {
	it("命中越多分越高", () => {
		expect(scoreDoc(5, false)).toBeGreaterThan(scoreDoc(1, false));
		expect(scoreDoc(50, false)).toBeGreaterThan(scoreDoc(5, false));
	});

	it("对数抑制：50 次不该是 5 次的 10 倍（防长文刷分）", () => {
		const a = scoreDoc(5, false);
		const b = scoreDoc(50, false);
		expect(b).toBeGreaterThan(a);
		// 线性会差 45 倍；对数后差不到 3
		expect(b - a).toBeLessThan(3);
	});

	it("标题命中单独加权：同命中数时标题命中的排前面", () => {
		expect(scoreDoc(3, true)).toBeGreaterThan(scoreDoc(3, false));
		expect(scoreDoc(3, true) - scoreDoc(3, false)).toBeCloseTo(TITLE_HIT_BONUS);
	});

	it("0 次 / 负命中 = 0 分（log1p(0)=0，负数当 0 处理）", () => {
		expect(scoreDoc(0, false)).toBe(0);
		expect(scoreDoc(-1, false)).toBe(0);
		expect(scoreDoc(NaN, false)).toBe(0);
	});

	it("1 次命中 = ln2（与 log1p 口径一致）", () => {
		expect(scoreDoc(1, false)).toBeCloseTo(Math.log(2));
	});
});
