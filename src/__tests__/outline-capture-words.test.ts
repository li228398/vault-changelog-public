/**
 * @jest-environment jsdom
 */
/**
 * 「本次收录」字数口径（2026-11-10 信息提醒用）。
 * 与视图 fillSectionWords 同源：章节区间合并去重、同名标题按出现顺序对号。
 */
import {
	countSelectedWords,
	parseSections,
	mergeSectionRanges,
	countWordsInRanges,
} from "../core/outline-capture";

const TEXT = [
	"# 甲",
	"甲正文一二三",
	"## 子",
	"子正文四五六",
	"# 乙",
	"乙正文七八",
	"# 甲",
	"第二个甲正文",
].join("\n");

describe("countSelectedWords", () => {
	it("父子标题同时选中不重复计子节", () => {
		const both = countSelectedWords(TEXT, [{ title: "甲" }, { title: "子" }]);
		const parentOnly = countSelectedWords(TEXT, [{ title: "甲" }]);
		expect(both.words).toBe(parentOnly.words);
		expect(both.matched).toBe(2);
	});

	it("与视图头部口径一致（章节区间合并后计字）", () => {
		const lines = TEXT.split(/\r?\n/);
		const secs = parseSections(TEXT);
		const firstA = secs.find((s) => s.title === "甲")!;
		const b = secs.find((s) => s.title === "乙")!;
		const ranges = [
			{ line: firstA.line, end: firstA.end },
			{ line: b.line, end: b.end },
		];
		expect(countSelectedWords(TEXT, [{ title: "甲" }, { title: "乙" }]).words).toBe(
			countWordsInRanges(lines, mergeSectionRanges(ranges)),
		);
	});

	it("同名标题按出现顺序对号", () => {
		const first = countSelectedWords(TEXT, [{ title: "甲" }]);
		const twice = countSelectedWords(TEXT, [{ title: "甲" }, { title: "甲" }]);
		expect(twice.matched).toBe(2);
		expect(twice.words).toBeGreaterThan(first.words);
	});

	it("正文里找不到的标题不算字，如实报 matched", () => {
		expect(countSelectedWords(TEXT, [{ title: "不存在" }])).toEqual({ words: 0, matched: 0 });
	});

	it("空文本 / 空标题列表都不编造数字", () => {
		expect(countSelectedWords("", [{ title: "甲" }])).toEqual({ words: 0, matched: 0 });
		expect(countSelectedWords(TEXT, [])).toEqual({ words: 0, matched: 0 });
	});
});
