// 三插件字数口径共享件（`src/utils/word-count-core.ts`）护栏（2026-11-17）。
//
// 期望值全部写死：这些数字是三个插件共用的对外口径，改正则必须当场暴露，
// 不能靠「现算一遍再和自己比」蒙过去。
import { describe, it, expect } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import {
	countChineseChars,
	countEnglishWords,
	countTextWords,
	countWords as sharedCountWords,
	formatWordCount,
} from "../utils/word-count-core";
import { countWords as diffCountWords } from "../backends/diff";

const CN12 = "一二三四五六七八九十百千";
const EN6 = "alpha beta gamma delta epsilon zeta";

describe("共享件口径", () => {
	it("中文只数 \\u4e00-\\u9fa5，标点/数字/字母不计", () => {
		expect(countChineseChars(CN12)).toBe(12);
		expect(countChineseChars("中文，标点！123 abc")).toBe(4);
		expect(countChineseChars("")).toBe(0);
	});

	it("英文按 \\b\\w+\\b 计数，字母数字粘连算一个词", () => {
		expect(countEnglishWords(EN6)).toBe(6);
		expect(countEnglishWords("abc123 foo_bar")).toBe(2);
	});

	it("countWords 两档互斥；countTextWords 混合不低估", () => {
		expect(sharedCountWords(CN12, "chinese")).toBe(12);
		expect(sharedCountWords(EN6, "chinese")).toBe(0);
		expect(sharedCountWords(EN6, "english")).toBe(6);
		expect(countTextWords(`${CN12} ${EN6}`)).toBe(18);
	});

	it("formatWordCount 过万用万字、百万不保留小数", () => {
		expect(formatWordCount(0)).toBe("");
		expect(formatWordCount(9999)).toBe("9999 字");
		expect(formatWordCount(10000)).toBe("1.0 万字");
		expect(formatWordCount(1000000)).toBe("100 万字");
	});
});

describe("净字数与共享件同源", () => {
	it("diff.countWords 中英混排 = 中文 + 英文", () => {
		expect(diffCountWords(`${CN12} ${EN6}`)).toBe(18);
		expect(diffCountWords("")).toBe(0);
	});

	it("markdown 语法符号不算词（旧口径按空白切词会数成 1 个）", () => {
		expect(diffCountWords("### 立法权归属")).toBe(5);
		expect(diffCountWords("---")).toBe(0);
	});
});

describe("字数实现唯一性（源码级护栏）", () => {
	const src = path.join(__dirname, "..");
	const read = (p: string) => fs.readFileSync(path.join(src, p), "utf8");

	it("diff 与重复片段都委托共享件，旧的字数实现不留残影", () => {
		const diff = read("backends/diff.ts");
		expect(diff).toContain("return countTextWords(text)");
		// 旧实现特征：cjkCount 变量 + 空白切词计数（注意 tokenize() 里的 CJK 正则属于
		// diff 对齐用的分词器，不是字数口径，必须保留，所以这里不做"整文件禁正则"）。
		expect(diff).not.toContain("const cjkCount");
		expect(diff).not.toContain(".split(/\\s+/).filter((w) => w.length > 0)");

		const dup = read("duplicate-detect.ts");
		expect(dup).toContain("words: countTextWords(raw)");
		expect(dup).not.toContain("function countWords");
	});
});
