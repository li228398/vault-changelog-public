/**
 * 频道数据模型（纯函数）—— 2026-11-22。
 *
 * 守护四件事：
 *   ① 领域派生口径与知识地图一致（按领域名合并、按去重篇数计数）；
 *   ② 多根标签时必须「任一命中」，不能 AND 成空集；
 *   ③ 排序稳定（同值用 path 收尾），翻页切片不重不漏；
 *   ④ 「不再推荐」30 天过期边界。
 */

import type { DocMeta } from "../core/search-filter";
import {
	addMute,
	buildFeed,
	channelSubtitle,
	deriveDomainChannels,
	hashString,
	makeChannel,
	makeShuffleSeed,
	muteActive,
	excerptOf,
	pruneMutes,
	visibleSlice,
	type ChannelDef,
	type ChannelMute,
} from "../core/channel-model";

function meta(path: string, patch: Partial<DocMeta> = {}): DocMeta {
	return {
		path,
		ctime: Date.parse("2026-01-01T00:00:00"),
		mtime: Date.parse("2026-06-01T00:00:00"),
		tags: [],
		status: "未读",
		rating: 0,
		progress: 0,
		idle: false,
		overdue: false,
		...patch,
	};
}

function domainChips(domain: string): ChannelDef["chips"] {
	return [{ id: "c1", kind: "tag", value: `关键词/${domain}` }];
}

describe("领域派生", () => {
	const files = [
		{ path: "a.md", tags: ["关键词/政治/联邦", "关键词/政治/宪法"] },
		{ path: "b.md", tags: ["关键词/政治/选举"] },
		{ path: "c.md", tags: ["关键词/经济/宏观"] },
		{ path: "d.md", tags: ["读书/技术"] },
	];

	it("同一篇挂多个同领域关键词只算 1 篇", () => {
		const list = deriveDomainChannels(files, ["关键词"]);
		const politics = list.find((x) => x.def.name === "政治");
		expect(politics?.count).toBe(2);
		expect(list.find((x) => x.def.name === "经济")?.count).toBe(1);
	});

	it("非根标签不生成频道", () => {
		const list = deriveDomainChannels(files, ["关键词"]);
		expect(list.map((x) => x.def.name)).not.toContain("技术");
	});

	it("按篇数降序；minCount 可过滤", () => {
		const list = deriveDomainChannels(files, ["关键词"]);
		expect(list[0].def.name).toBe("政治");
		expect(deriveDomainChannels(files, ["关键词"], { minCount: 2 })).toHaveLength(1);
	});

	it("多根同名领域合并成一个频道，chips 用「或」而不是 AND", () => {
		const mixed = [
			{ path: "a.md", tags: ["关键词/政治/联邦"] },
			{ path: "b.md", tags: ["文章/政治/评论"] },
		];
		const list = deriveDomainChannels(mixed, ["文章", "关键词"]);
		expect(list).toHaveLength(1);
		const chips = list[0].def.chips;
		expect(chips).toHaveLength(2);
		// 多根时两颗都要是「或」——只标第二颗的话，第一颗仍在 AND 组，另一个根永远不命中。
		expect(chips.every((c) => c.or === true)).toBe(true);

		// 求值验证：只挂「文章/政治」的笔记也必须命中
		const feed = buildFeed([meta("b.md", { tags: ["文章/政治"] })], list[0].def);
		expect(feed).toHaveLength(1);
	});

	it("派生频道的 id 稳定（排除表能跟着走）", () => {
		const a = deriveDomainChannels(files, ["关键词"]).find((x) => x.def.name === "政治");
		const b = deriveDomainChannels(files, ["关键词"]).find((x) => x.def.name === "政治");
		expect(a?.def.id).toBe(b?.def.id);
	});
});

describe("求值与排序", () => {
	const def = (sort: ChannelDef["sort"], seed?: string): ChannelDef => ({
		...makeChannel("c", "测试", domainChips("政治"), sort),
		shuffleSeed: seed,
	});

	it("只留命中 chips 的笔记", () => {
		const metas = [
			meta("a.md", { tags: ["关键词/政治"] }),
			meta("b.md", { tags: ["关键词/经济"] }),
			meta("c.md", { tags: ["关键词/政治/联邦"] }),
		];
		expect(buildFeed(metas, def("recent")).map((m) => m.path)).toEqual(["a.md", "c.md"]);
	});

	it("最近：mtime 降序，同秒用 path 收尾（顺序唯一，翻页不重不漏）", () => {
		const t = Date.parse("2026-06-01T00:00:00");
		const metas = [
			meta("b.md", { tags: ["关键词/政治"], mtime: t }),
			meta("a.md", { tags: ["关键词/政治"], mtime: t }),
			meta("c.md", { tags: ["关键词/政治"], mtime: t + 1000 }),
		];
		expect(buildFeed(metas, def("recent")).map((m) => m.path)).toEqual(["c.md", "a.md", "b.md"]);
	});

	it("未读优先：未读 → 在读 → 已读，同组按最近", () => {
		const t = Date.parse("2026-06-01T00:00:00");
		const tags = ["关键词/政治"];
		const metas = [
			meta("read.md", { tags, status: "已读", mtime: t + 3000 }),
			meta("doing.md", { tags, status: "在读", mtime: t + 2000 }),
			meta("new.md", { tags, status: "", mtime: t }),
		];
		expect(buildFeed(metas, def("unreadFirst")).map((m) => m.path)).toEqual([
			"new.md",
			"doing.md",
			"read.md",
		]);
	});

	it("久未动：mtime 升序（最久没碰的在前）", () => {
		const tags = ["关键词/政治"];
		const metas = [
			meta("new.md", { tags, mtime: 300 }),
			meta("old.md", { tags, mtime: 100 }),
			meta("mid.md", { tags, mtime: 200 }),
		];
		expect(buildFeed(metas, def("idle")).map((m) => m.path)).toEqual([
			"old.md",
			"mid.md",
			"new.md",
		]);
	});

	it("随机：同 seed 顺序稳定，不同 seed 会变", () => {
		const tags = ["关键词/政治"];
		const metas = Array.from({ length: 60 }, (_, i) =>
			meta(`n${String(i).padStart(2, "0")}.md`, { tags }),
		);
		const a = buildFeed(metas, def("shuffle", "2026-11-22")).map((m) => m.path);
		const b = buildFeed(metas, def("shuffle", "2026-11-22")).map((m) => m.path);
		const c = buildFeed(metas, def("shuffle", "2026-11-23")).map((m) => m.path);
		expect(a).toEqual(b);
		expect(c).not.toEqual(a);
	});

	it("shuffleSeed 缺省时按当天日期生成（当天稳定）", () => {
		const now = Date.parse("2026-11-22T10:00:00");
		expect(makeShuffleSeed(now)).toBe("2026-11-22");
	});

	it("分页切片：无重复、无遗漏", () => {
		const tags = ["关键词/政治"];
		const metas = Array.from({ length: 95 }, (_, i) => meta(`p${i}.md`, { tags, mtime: i }));
		const feed = buildFeed(metas, def("recent"));
		const shown: string[] = [];
		for (let n = 30; n < feed.length + 30; n += 30) {
			const page = visibleSlice(feed, n);
			shown.length = 0;
			shown.push(...page.items.map((m) => m.path));
			expect(page.hasMore).toBe(n < feed.length);
		}
		const all = visibleSlice(feed, 1000);
		expect(all.items).toHaveLength(95);
		expect(new Set(all.items.map((m) => m.path)).size).toBe(95);
		expect(all.hasMore).toBe(false);
	});
});

describe("「不再推荐」排除表", () => {
	const day = 86400000;
	const now = Date.parse("2026-11-22T00:00:00");

	it("29 天内有效、满 30 天自动恢复", () => {
		const list = addMute([], "a.md", now);
		expect(muteActive(list, "a.md", now + 29 * day)).toBe(true);
		expect(muteActive(list, "a.md", now + 30 * day)).toBe(false);
	});

	it("同路径重复标记只覆盖，不叠加（有效期从最近一次算起）", () => {
		let list = addMute([], "a.md", now);
		list = addMute(list, "a.md", now + day);
		expect(list).toHaveLength(1);
		expect(muteActive(list, "a.md", now + 30 * day)).toBe(true);
		expect(muteActive(list, "a.md", now + 31 * day)).toBe(false);
	});

	it("写入时顺手清掉过期项（防无限增长）", () => {
		const list: ChannelMute[] = [
			{ path: "old.md", until: now - day },
			{ path: "live.md", until: now + day },
		];
		const next = addMute(list, "new.md", now);
		expect(next.map((m) => m.path).sort()).toEqual(["live.md", "new.md"]);
	});

	it("pruneMutes 清掉空频道键", () => {
		const map = {
			a: [{ path: "x.md", until: now - 1 }],
			b: [{ path: "y.md", until: now + 1 }],
		};
		const pruned = pruneMutes(map, now);
		expect(Object.keys(pruned)).toEqual(["b"]);
	});

	it("buildFeed 会剔除被排除的笔记", () => {
		const metas = [
			meta("a.md", { tags: ["关键词/政治"] }),
			meta("b.md", { tags: ["关键词/政治"] }),
		];
		const def: ChannelDef = makeChannel("c", "测试", domainChips("政治"));
		const feed = buildFeed(metas, def, { nowMs: now, muted: [{ path: "a.md", until: now + day }] });
		expect(feed.map((m) => m.path)).toEqual(["b.md"]);
	});
});

describe("文案与工具", () => {
	it("领域频道副标题写清派生来源", () => {
		const def: ChannelDef = {
			...makeChannel("c", "政治", domainChips("政治")),
			source: "domain",
			domain: { roots: ["关键词"], name: "政治" },
		};
		expect(channelSubtitle(def, 42)).toBe("42 篇 · 派生自 关键词/政治");
	});

	it("自建频道副标题写条件数", () => {
		const def = makeChannel("c", "自建", domainChips("政治"));
		expect(channelSubtitle(def, 0)).toBe("0 篇 · 1 个条件");
	});

	it("hashString 稳定且非负", () => {
		expect(hashString("a.md|2026-11-22")).toBe(hashString("a.md|2026-11-22"));
		expect(hashString("a.md")).toBeGreaterThanOrEqual(0);
	});

	it("摘要：跳过 frontmatter，取正文前两行并去掉标记", () => {
		const raw = [
			"---",
			"阅读状态: 在读",
			"---",
			"# 联邦制",
			"",
			"联邦制是**复合制**的一种，见 [[州际贸易|贸易条款]]。",
			"- 第二个要点",
			"第三行不该出现",
		].join("\n");
		const s = excerptOf(raw);
		expect(s).toContain("复合制");
		expect(s).toContain("贸易条款");
		// 只取前两行（标题 + 段落）：第三行要点不该出现在摘要里
		expect(s).not.toContain("第二个要点");
		expect(s).not.toContain("第三行");
		expect(s).not.toContain("阅读状态");
	});

	it("摘要：超长截断并加省略号", () => {
		const s = excerptOf("啊".repeat(300), 20);
		expect(s.length).toBe(21);
		expect(s.endsWith("…")).toBe(true);
	});

	it("摘要：跳过属性行 / 标签行 / 日期行，挑真正的正文", () => {
		const raw = [
			"---",
			"阅读状态: 未读",
			"---",
			"归档",
			"不漫游",
			"#归档 [归档时间::2024-12-30]",
			"关键词/领域/郑州",
			"2026 ## 2026-11-09",
			"郑州在 1954 年成为河南省会，此前长期是开封。",
		].join("\n");
		const s = excerptOf(raw);
		expect(s).toContain("河南省会");
		expect(s).not.toContain("归档");
		expect(s).not.toContain("不漫游");
		expect(s).not.toContain("关键词/领域");
	});

	it("摘要：整篇都是元数据时给空串，不硬凑一行垃圾", () => {
		expect(excerptOf("归档\n不漫游\n关键词/领域/郑州\n2024-12-30")).toBe("");
	});
});
