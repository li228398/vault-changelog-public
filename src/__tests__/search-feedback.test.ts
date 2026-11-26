/**
 * 搜索反馈核心（core/search-feedback.ts）单测。
 *
 * 为什么这些断言必须存在：排序权重是「能不能把噪音排出去」的唯一保障，
 * 而权重写错**肉眼完全看不出来**（结果顺序只是"看起来有点乱"）。
 * 时间相关的衰减必须注入固定 now，否则测试会在不同日期跑出不同结果。
 */
import {
	computeWeight,
	feedbackKey,
	feedbackStats,
	hasFeedback,
	isQueryScoped,
	FEEDBACK_MAX,
	queryFingerprint,
	removeFeedback,
	UNRELATED_HALFLIFE_DAYS,
	upsertFeedback,
	VERDICT_WEIGHT,
	type SearchFeedback,
} from "../core/search-feedback";

const NOW = Date.parse("2026-10-06T12:00:00Z");
const DAY = 86_400_000;
const at = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();

const fb = (
	path: string,
	verdict: SearchFeedback["verdict"],
	opts: { queryHash?: string; daysAgo?: number } = {},
): SearchFeedback => ({
	path,
	verdict,
	at: at(opts.daysAgo ?? 0),
	...(opts.queryHash ? { queryHash: opts.queryHash } : {}),
});

describe("search-feedback：作用域与键", () => {
	it("相关/不相关是查询内作用域，其余三项是全局", () => {
		expect(isQueryScoped("related")).toBe(true);
		expect(isQueryScoped("unrelated")).toBe(true);
		expect(isQueryScoped("pin")).toBe(false);
		expect(isQueryScoped("star")).toBe(false);
		expect(isQueryScoped("later")).toBe(false);
	});

	it("键含 verdict：★/置顶/稍后处理彼此不同，查询内两项也不同", () => {
		// 键必须含 verdict —— 否则 ★ 与置顶的键相同，写一个挤掉另一个
		expect(feedbackKey("a.md", "Q1", "related")).not.toBe(feedbackKey("a.md", "Q1", "unrelated"));
		expect(feedbackKey("a.md", undefined, "star")).not.toBe(feedbackKey("a.md", undefined, "pin"));
		expect(feedbackKey("a.md", undefined, "star")).not.toBe(feedbackKey("a.md", undefined, "later"));
		// 查询内项带 queryHash 前缀：不同查询的评价不会互相命中
		expect(feedbackKey("a.md", "Q1", "related")).toContain("Q1");
		expect(feedbackKey("a.md", "Q2", "related")).not.toBe(feedbackKey("a.md", "Q1", "related"));
		// 同项同作用域 → 键相同（覆盖 / 取消都靠这个）
		expect(feedbackKey("a.md", "Q1", "related")).toBe(feedbackKey("a.md", "Q1", "related"));
	});
});

describe("search-feedback：写入与取消", () => {
	it("同键覆盖（改判related → unrelated 不会留下两条）", () => {
		let list: SearchFeedback[] = [];
		list = upsertFeedback(list, fb("a.md", "related", { queryHash: "Q1" }));
		list = upsertFeedback(list, fb("a.md", "unrelated", { queryHash: "Q1" }));
		expect(list).toHaveLength(1);
		expect(list[0].verdict).toBe("unrelated");
	});

	it("全局项与查询内项可并存（★ 与「不相关」互不覆盖）", () => {
		let list: SearchFeedback[] = [];
		list = upsertFeedback(list, fb("a.md", "star"));
		list = upsertFeedback(list, fb("a.md", "unrelated", { queryHash: "Q1" }));
		expect(list).toHaveLength(2);
	});

	it("★ / 置顶 / 稍后处理三项互不覆盖（键必须含 verdict）", () => {
		// 回归：初版键不含 verdict，三项的键都是 path → 写第二个就把第一个挤掉
		let list: SearchFeedback[] = [];
		list = upsertFeedback(list, fb("a.md", "star"));
		list = upsertFeedback(list, fb("a.md", "pin"));
		list = upsertFeedback(list, fb("a.md", "later"));
		expect(list).toHaveLength(3);
		expect(list.map((f) => f.verdict).sort()).toEqual(["later", "pin", "star"]);
		// 取消其中一项，另外两项必须还在
		list = removeFeedback(list, "a.md", undefined, "star");
		expect(list).toHaveLength(2);
		expect(hasFeedback(list, "a.md", undefined, "pin")).toBe(true);
		expect(hasFeedback(list, "a.md", undefined, "later")).toBe(true);
	});

	it("改判相关性会清掉旧的那一条（related ⇄ unrelated 互斥）", () => {
		let list: SearchFeedback[] = [];
		list = upsertFeedback(list, fb("a.md", "unrelated", { queryHash: "Q1" }));
		list = upsertFeedback(list, fb("a.md", "related", { queryHash: "Q1" }));
		expect(list).toHaveLength(1);
		expect(list[0].verdict).toBe("related");
		// 另一查询的不相关评价不受影响
		list = upsertFeedback(list, fb("a.md", "unrelated", { queryHash: "Q2" }));
		expect(list).toHaveLength(2);
	});

	it("不同查询的同一篇互不干扰", () => {
		let list: SearchFeedback[] = [];
		list = upsertFeedback(list, fb("a.md", "unrelated", { queryHash: "Q1" }));
		list = upsertFeedback(list, fb("a.md", "related", { queryHash: "Q2" }));
		expect(list).toHaveLength(2);
		expect(hasFeedback(list, "a.md", "Q1", "unrelated")).toBe(true);
		expect(hasFeedback(list, "a.md", "Q2", "unrelated")).toBe(false);
	});

	it("取消是精确删除，不留空值垃圾记录", () => {
		let list: SearchFeedback[] = [];
		list = upsertFeedback(list, fb("a.md", "star"));
		list = upsertFeedback(list, fb("b.md", "star"));
		list = removeFeedback(list, "a.md", undefined, "star");
		expect(list.map((f) => f.path)).toEqual(["b.md"]);
	});

	it("超出上限时淘汰最旧的，且保住最新的", () => {
		let list: SearchFeedback[] = [];
		// 多写一条触发上限
		for (let i = 0; i <= FEEDBACK_MAX; i++) {
			list = upsertFeedback(list, fb(`n${i}.md`, "star", { daysAgo: FEEDBACK_MAX - i }));
		}
		expect(list).toHaveLength(FEEDBACK_MAX);
		expect(list.some((f) => f.path === `n${FEEDBACK_MAX}.md`)).toBe(true);
		expect(list.some((f) => f.path === "n0.md")).toBe(false);
	});
});

describe("search-feedback：排序权重（核心契约）", () => {
	it("未评价 = 0（走基准排序：标题命中 / mtime）", () => {
		expect(computeWeight([], "a.md", "Q1", NOW)).toBe(0);
	});

	it("档位次序：置顶 > 收藏 > 相关 > 稍后处理", () => {
		expect(VERDICT_WEIGHT.pin).toBeGreaterThan(VERDICT_WEIGHT.star);
		expect(VERDICT_WEIGHT.star).toBeGreaterThan(VERDICT_WEIGHT.related);
		expect(VERDICT_WEIGHT.related).toBeGreaterThan(VERDICT_WEIGHT.later);
	});

	it("不相关为负（沉底但不为 0 → 不隐藏）", () => {
		const w = computeWeight([fb("a.md", "unrelated", { queryHash: "Q1" })], "a.md", "Q1", NOW);
		expect(w).toBeLessThan(0);
	});

	it("取最强的一个而非累加：先判不相关、后又置顶 → 取置顶", () => {
		const list = [
			fb("a.md", "unrelated", { queryHash: "Q1" }),
			fb("a.md", "pin"),
		];
		expect(computeWeight(list, "a.md", "Q1", NOW)).toBe(VERDICT_WEIGHT.pin);
	});

	it("不相关只在本查询生效（换查询即失效）", () => {
		const list = [fb("a.md", "unrelated", { queryHash: "Q1" })];
		expect(computeWeight(list, "a.md", "Q1", NOW)).toBeLessThan(0);
		expect(computeWeight(list, "a.md", "Q2", NOW)).toBe(0);
	});

	it("全局项跨查询生效", () => {
		const list = [fb("a.md", "star")];
		expect(computeWeight(list, "a.md", "Q1", NOW)).toBe(VERDICT_WEIGHT.star);
		expect(computeWeight(list, "a.md", "Q2", NOW)).toBe(VERDICT_WEIGHT.star);
	});

	it("不相关按半衰期衰减：过期后仍为负但绝对值变小（不永久压制）", () => {
		const fresh = computeWeight(
			[fb("a.md", "unrelated", { queryHash: "Q1", daysAgo: 0 })],
			"a.md", "Q1", NOW,
		);
		const half = computeWeight(
			[fb("a.md", "unrelated", { queryHash: "Q1", daysAgo: UNRELATED_HALFLIFE_DAYS })],
			"a.md", "Q1", NOW,
		);
		const old = computeWeight(
			[fb("a.md", "unrelated", { queryHash: "Q1", daysAgo: UNRELATED_HALFLIFE_DAYS * 4 })],
			"a.md", "Q1", NOW,
		);
		// 仍是负（不隐藏），但绝对值依次变小（逐渐淡出惩罚）
		expect(half).toBeLessThan(0);
		expect(old).toBeLessThan(0);
		expect(Math.abs(half)).toBeLessThan(Math.abs(fresh));
		expect(Math.abs(old)).toBeLessThan(Math.abs(half));
		// 四倍半衰期 ≈ 1/16
		expect(Math.abs(old) / Math.abs(fresh)).toBeCloseTo(1 / 16, 2);
	});

	it("正向信号永不衰减（半衰期后再看依然是收藏/置顶）", () => {
		const old = computeWeight([fb("a.md", "star", { daysAgo: 365 })], "a.md", "Q1", NOW);
		expect(old).toBe(VERDICT_WEIGHT.star);
	});

	it("时间戳坏掉时不衰减也不抛（脏数据不该让整个排序崩）", () => {
		const list: SearchFeedback[] = [
			{ path: "a.md", verdict: "unrelated", queryHash: "Q1", at: "不是日期" },
		];
		expect(() => computeWeight(list, "a.md", "Q1", NOW)).not.toThrow();
		expect(computeWeight(list, "a.md", "Q1", NOW)).toBeLessThan(0);
	});

	it("别的笔记的反馈不会串味到本文（键必须含path）", () => {
		const list = [fb("other.md", "pin")];
		expect(computeWeight(list, "a.md", "Q1", NOW)).toBe(0);
	});
});

describe("search-feedback：统计（收藏夹「你的判断」页）", () => {
	it("laterStarred：判过不相关、后来又收藏的篇数", () => {
		const list = [
			fb("a.md", "unrelated", { queryHash: "Q1" }),
			fb("a.md", "star"),
			fb("b.md", "unrelated", { queryHash: "Q1" }),
		];
		const s = feedbackStats(list);
		expect(s.unrelated).toBe(2);
		expect(s.starred).toBe(1);
		expect(s.laterStarred).toBe(1);
	});

	it("同一篇多次评价只算一次（去重）", () => {
		const list = [
			fb("a.md", "unrelated", { queryHash: "Q1" }),
			fb("a.md", "unrelated", { queryHash: "Q2" }),
			fb("a.md", "related", { queryHash: "Q3" }),
		];
		const s = feedbackStats(list);
		expect(s.unrelated).toBe(1);
		expect(s.related).toBe(1);
		expect(s.judged).toBe(1);
	});
});

describe("search-feedback：查询归因哈希", () => {
	it("同一检索意图必得同一值（大小写 / 顺序无关）", () => {
		const a = queryFingerprint({ query: "明朝 经济", mode: "all" });
		const b = queryFingerprint({ query: "明朝 经济", mode: "all" });
		expect(a).toBe(b);
	});

	it("关键词或模式不同 → 归因不同（否则评价会串到别的检索上）", () => {
		const a = queryFingerprint({ query: "明朝", mode: "all" });
		const b = queryFingerprint({ query: "明朝", mode: "title" });
		const c = queryFingerprint({ query: "宋朝", mode: "all" });
		expect(a).not.toBe(b);
		expect(a).not.toBe(c);
	});

	it("布尔词组参与归因（换检索结构 = 换意图）", () => {
		const a = queryFingerprint({ query: "x", mode: "all", any: ["经济", "贸易"] });
		const b = queryFingerprint({ query: "x", mode: "all", any: ["贸易", "经济"] });
		expect(a).toBe(b);
		const c = queryFingerprint({ query: "x", mode: "all", any: ["经济"] });
		expect(a).not.toBe(c);
	});
});