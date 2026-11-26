// 阅读状态底层读取函数的边界回归测试。
// 目的：确保阅读画像/书架依赖的 frontmatter 读取在任何畸形数据下都不抛错、
// 不返回 undefined 之外的危险值（直接防止「某笔记 frontmatter 畸形 → 阅读画像加载失败」）。
import {
	getReadingStatus,
	getReadingDates,
	getNoteTags,
	getNoteWordCount,
	isOverdue,
} from "../reading-status";

// 最小 app mock：metadataCache.getFileCache 返回给定 frontmatter。
function fakeFile(fm: Record<string, unknown>) {
	const file: any = { path: "note.md", basename: "note", stat: { size: 300 } };
	const app: any = {
		metadataCache: { getFileCache: () => ({ frontmatter: fm }) },
	};
	return { app, file };
}

describe("阅读状态底层读取（边界 / 畸形数据不抛错）", () => {
	it("getReadingStatus：畸形/未知值一律静默回退「未读」", () => {
		expect(getReadingStatus(fakeFile({}).app, fakeFile({}).file)).toBe("未读");
		expect(getReadingStatus(fakeFile({ 阅读状态: 123 }).app, fakeFile({}).file)).toBe("未读");
		expect(getReadingStatus(fakeFile({ 阅读状态: "在读" }).app, fakeFile({}).file)).toBe("在读");
		expect(getReadingStatus(fakeFile({ 阅读状态: "已读" }).app, fakeFile({}).file)).toBe("已读");
		expect(getReadingStatus(fakeFile({ 阅读状态: "其它" }).app, fakeFile({}).file)).toBe("未读");
	});

	it("getReadingDates：非字符串/缺失/非法 priority 不抛，返回安全结构", () => {
		const ok = getReadingDates({ 开始日期: "2026-01-01", 计划日期: "2026-01-15", 已读日期: "2026-02-01", 阅读优先级: "优先" });
		expect(ok.start).toBe("2026-01-01");
		expect(ok.plan).toBe("2026-01-15");
		expect(ok.done).toBe("2026-02-01");
		expect(ok.priority).toBe("优先");

		const empty = getReadingDates({});
		expect(empty.start).toBeUndefined();
		expect(empty.priority).toBeUndefined();

		const badPrio = getReadingDates({ 阅读优先级: "急救" });
		expect(badPrio.priority).toBeUndefined();

		const numDates = getReadingDates({ 开始日期: 20260101 });
		expect(numDates.start).toBeUndefined();
	});

	it("getNoteTags：数组/字符串/内联/混合 均不抛且去 # 排序", () => {
		expect(getNoteTags(fakeFile({ tags: ["#a", "b"] }).app, fakeFile({}).file)).toEqual(["a", "b"]);
		expect(getNoteTags(fakeFile({ tags: "x, y" }).app, fakeFile({}).file)).toEqual(["x", "y"]);
		expect(getNoteTags(fakeFile({}).app, fakeFile({}).file)).toEqual([]);
		const inline = { tags: undefined };
		const app: any = {
			metadataCache: {
				getFileCache: () => ({ frontmatter: inline, tags: [{ tag: "#z" }, { tag: "w" }] }),
			},
		};
		expect(getNoteTags(app, fakeFile({}).file)).toEqual(["w", "z"]);
	});

	it("getNoteWordCount：缺 words 时按 stat.size 粗估，不为 0/NaN", () => {
		expect(getNoteWordCount(fakeFile({}).app, fakeFile({}).file)).toBeGreaterThan(0);
		expect(getNoteWordCount(fakeFile({ words: 0 }).app, fakeFile({}).file)).toBeGreaterThan(0);
		expect(Number.isFinite(getNoteWordCount(fakeFile({ words: 50 }).app, fakeFile({}).file))).toBe(true);
	});

	it("isOverdue：空/非法计划日期不抛且返回 false", () => {
		expect(isOverdue()).toBe(false);
		expect(isOverdue("")).toBe(false);
		expect(isOverdue("not-a-date")).toBe(false);
		expect(isOverdue("2020-01-01")).toBe(true); // 早于今天
	});
});
