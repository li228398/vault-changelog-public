/**
 * 搜索 · BM25 相关度护栏（2026-11-18）
 *
 * 用户诉求「按相关度排序，先看匹配度最高的几篇」。守住四条：
 *  ① 词频越高分越高，但**饱和**（BM25 的 k1）：同一词出现 50 次不该是 5 次的 10 倍；
 *  ② **稀有词更值钱**（idf）：只在少数笔记出现的词，命中它应显著加分；
 *  ③ **长文不刷分**（长度归一化 b）：长文提同一个词的绝对次数多，但按 dl/avgdl 归一回；
 *  ④ 标题/文件名命中额外加权；无命中 = 0 分。
 */
import {
	createRankCorpus,
	observeDoc,
	bm25Score,
	countOccurrences,
	BM25_K1,
	BM25_B,
} from "../core/search-rank";
import { TITLE_HIT_BONUS } from "../core/search-score";

describe("countOccurrences", () => {
	it("统计非重叠出现次数", () => {
		expect(countOccurrences("abcabcabc", "abc")).toBe(3);
		expect(countOccurrences("aaaa", "aa")).toBe(2); // 非重叠
		expect(countOccurrences("hello", "zzz")).toBe(0);
		expect(countOccurrences("", "a")).toBe(0);
		expect(countOccurrences("a", "")).toBe(0);
	});
});

describe("observeDoc 语料累计", () => {
	it("累计 N / totalLen / df，并返回该篇 tf", () => {
		const c = createRankCorpus();
		const tf1 = observeDoc(c, "apple banana apple", ["apple", "banana"]);
		expect(tf1.get("apple")).toBe(2);
		expect(tf1.get("banana")).toBe(1);
		expect(c.N).toBe(1);
		expect(c.df.get("apple")).toBe(1);
		observeDoc(c, "apple cherry", ["apple", "banana"]);
		expect(c.N).toBe(2);
		expect(c.df.get("apple")).toBe(2); // 两篇都含 apple
		expect(c.df.get("banana")).toBe(1); // 只有第一篇含
	});

	it("未出现的词不进 tf（不送分）", () => {
		const c = createRankCorpus();
		const tf = observeDoc(c, "只有苹果", ["苹果", "香蕉"]);
		expect(tf.has("香蕉")).toBe(false);
		expect(tf.get("苹果")).toBe(1);
	});
});

describe("bm25Score", () => {
	function corpusOf(docs: string[], terms: string[]) {
		const c = createRankCorpus();
		const tfs = docs.map((d) => observeDoc(c, d, terms));
		return { c, tfs };
	}

	it("词频：同一词出现越多分越高，但饱和（不超过 10 倍关系）", () => {
		const { c, tfs } = corpusOf(
			["x x x x x", "x x x x x x x x x x x x x x x x x x x x x x x x x x x x x x x x x x x x x x x x x x x x x x x x x x"],
			["x"],
		);
		const s5 = bm25Score(tfs[0], c, 5, false);
		const s50 = bm25Score(tfs[1], c, 50, false);
		expect(s50).toBeGreaterThan(s5);
		expect(s50 / s5).toBeLessThan(10); // 饱和，不是线性
	});

	it("稀有词（idf）比遍地都是的词更值钱", () => {
		// 语料：10 篇都含常见词 common，只有 1 篇含 rare
		const docs: string[] = [];
		for (let i = 0; i < 10; i++) docs.push("common common");
		docs[0] = "common rare";
		const c = createRankCorpus();
		const tfs = docs.map((d) => observeDoc(c, d, ["common", "rare"]));
		// 同一篇文档里，命中 rare 拉高 vs 只命中 common
		const withRare = bm25Score(tfs[0], c, 12, false); // common + rare
		const onlyCommon = bm25Score(tfs[1], c, 13, false); // 仅 common（两词长）
		expect(withRare).toBeGreaterThan(onlyCommon);
	});

	it("长度归一化：短文的单次命中不应被长篇同词频压过", () => {
		const terms = ["目标"];
		const c = createRankCorpus();
		// 短篇：目标 + 少量填充；长篇：目标 + 大量填充（但只提一次）
		const shortDoc = "目标 干净 短";
		const longDoc = "目标 " + "填充".repeat(500);
		const tfShort = observeDoc(c, shortDoc, terms);
		const tfLong = observeDoc(c, longDoc, terms);
		// 补语料规模，让 avgdl 稳定
		for (let i = 0; i < 8; i++) observeDoc(c, "填充", terms);
		const sShort = bm25Score(tfShort, c, shortDoc.length, false);
		const sLong = bm25Score(tfLong, c, longDoc.length, false);
		expect(sShort).toBeGreaterThan(sLong);
	});

	it("标题命中额外加常量权重", () => {
		const { c, tfs } = corpusOf(["关键 词"], ["关键"]);
		const withTitle = bm25Score(tfs[0], c, 3, true);
		const noTitle = bm25Score(tfs[0], c, 3, false);
		expect(withTitle - noTitle).toBeCloseTo(TITLE_HIT_BONUS);
	});

	it("无命中 = 0 分（不因负数/空变负）", () => {
		const c = createRankCorpus();
		observeDoc(c, "无关内容", ["目标"]);
		const empty = observeDoc(c, "无关内容", ["目标"]);
		expect(bm25Score(empty, c, 4, false)).toBe(0);
	});

	it("参数为常用默认值", () => {
		expect(BM25_K1).toBe(1.2);
		expect(BM25_B).toBe(0.75);
	});
});
