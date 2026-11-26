import { isExcluded, markIncomplete, type IncompleteMarkCfg } from "../core/incomplete-mark";

const cfg: IncompleteMarkCfg = {
	targetWords: 10000,
	excludeFolders: ["素材", "附件"],
	excludeTags: ["日记", "daily"],
	ignoredPaths: ["笔记/不想管的一篇.md"],
};

describe("未完成笔记：排除规则优先于一切", () => {
	it("手动忽略的路径一律不标记（哪怕一个字没写）", () => {
		const m = markIncomplete({ path: "笔记/不想管的一篇.md", words: 0, tags: [] }, cfg);
		expect(m).toEqual({ incomplete: false, progress: 0, pct: 0, tier: 0, reason: "excluded" });
	});

	it("排除文件夹：自身与子路径都算", () => {
		expect(isExcluded("素材", [], cfg)).toBe(true);
		expect(isExcluded("素材/图片/甲.png.md", [], cfg)).toBe(true);
		expect(isExcluded("素材库", [], cfg)).toBe(false); // 前缀必须整段匹配
	});

	it("排除标签：精确匹配（与侧边栏视图 computeOne 同口径）", () => {
		expect(isExcluded("日记/2026-10-12.md", ["日记"], cfg)).toBe(true);
		expect(isExcluded("甲.md", ["日记"], cfg)).toBe(true);
		expect(isExcluded("甲.md", ["日记/2026"], cfg)).toBe(false);
	});
});

describe("未完成笔记：四档进度", () => {
	it("空笔记归第 1 档（进度 0 不能等于「不标记」）", () => {
		const m = markIncomplete({ path: "甲.md", words: 0, tags: [] }, cfg);
		expect(m.tier).toBe(1);
		expect(m.incomplete).toBe(true);
		expect(m.pct).toBe(0);
	});

	it("档位边界：20% / 50% / 80% / 99% / 100%", () => {
		const t = (w: number) => markIncomplete({ path: "甲.md", words: w, tags: [] }, cfg).tier;
		expect(t(1)).toBe(1); // 0.01% → 1
		expect(t(2000)).toBe(1); // 20% → 1
		expect(t(2001)).toBe(2); // 20.01% → 2
		expect(t(5000)).toBe(3); // 50% → 3
		expect(t(8000)).toBe(4); // 80% → 4
		expect(t(9999)).toBe(4); // 99.99% → 4
	});

	it("达到目标 → 不标记", () => {
		const m = markIncomplete({ path: "甲.md", words: 10000, tags: [] }, cfg);
		expect(m).toEqual({ incomplete: false, progress: 1, pct: 100, tier: 0, reason: "done" });
	});

	it("超过目标也封顶在 100%，不会出现 >100%", () => {
		const m = markIncomplete({ path: "甲.md", words: 999999, tags: [] }, cfg);
		expect(m.progress).toBe(1);
		expect(m.pct).toBe(100);
	});
});

describe("未完成笔记：配置兜底", () => {
	it("targetWords 缺失/为 0 → 按 1 算，不会除零出 NaN", () => {
		const m = markIncomplete(
			{ path: "甲.md", words: 1, tags: [] },
			{ targetWords: 0, excludeFolders: [], excludeTags: [], ignoredPaths: [] },
		);
		// 目标按 1 字算 → 1 字即达标（不标记）；关键是 progress 不是 NaN
		expect(m.progress).toBe(1);
		expect(Number.isNaN(m.progress)).toBe(false);
		expect(Number.isNaN(m.pct)).toBe(false);
	});

	it("字数为负数/非数字 → 按 0 算（空笔记档）", () => {
		const m = markIncomplete(
			{ path: "甲.md", words: -5, tags: [] },
			{ targetWords: 100, excludeFolders: [], excludeTags: [], ignoredPaths: [] },
		);
		expect(m.tier).toBe(1);
	});
});
