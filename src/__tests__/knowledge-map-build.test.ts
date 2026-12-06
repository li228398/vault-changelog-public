import {
	kwKey,
	filterKeywordTags,
	domainOf,
	keywordOf,
	classifyStage,
	buildDomainCards,
	buildDomainGrowthSeries,
	buildKmTreemap,
	computeTrend,
	computeKeywordCooccurrence,
	computeKeywordCloud,
	keywordMonths,
	notesCooccurring,
	type KmNote,
	type Stage,
} from "../core/knowledge-map-build";

function note(p: Partial<KmNote> & { path: string }): KmNote {
	return {
		tags: [],
		inbound: 0,
		read: false,
		hasRating: false,
		hasHighlight: false,
		wordCount: 100,
		createdTs: Date.UTC(2026, 0, 1),
		stale: false,
		...p,
	};
}

describe("知识地图 · 标签层级解析", () => {
	it("kwKey 归一：trim + 小写，合并变体", () => {
		expect(kwKey(" 联邦 ")).toBe("联邦");
		expect(kwKey("Federal")).toBe("federal");
	});

	it("filterKeywordTags 只保留 关键词/ 前缀", () => {
		expect(filterKeywordTags(["关键词/联邦", "普通标签", "关键词/哲学/康德"])).toEqual([
			"关键词/联邦",
			"关键词/哲学/康德",
		]);
	});

	it("domainOf / keywordOf 切分层级", () => {
		expect(domainOf("关键词/联邦/制宪会议")).toBe("联邦");
		expect(keywordOf("关键词/联邦/制宪会议")).toBe("制宪会议");
		expect(domainOf("关键词/联邦")).toBe("联邦");
		expect(keywordOf("关键词/联邦")).toBeNull();
		expect(domainOf("普通标签")).toBeNull();
	});
});

describe("知识地图 · 分类生命周期 classifyStage", () => {
	it("产出：入链 ≥ 2", () => {
		expect(classifyStage(note({ inbound: 2 }))).toBe(4);
		expect(classifyStage(note({ inbound: 1 }))).toBe(1);
	});
	it("消化：已读 / 评分 / 划线（任一，且不因陈旧降级）", () => {
		expect(classifyStage(note({ read: true, stale: true }))).toBe(3);
		expect(classifyStage(note({ hasRating: true }))).toBe(3);
		expect(classifyStage(note({ hasHighlight: true }))).toBe(3);
	});
	it("归类：有 关键词/ 标签", () => {
		expect(classifyStage(note({ tags: ["关键词/联邦"] }))).toBe(2);
	});
	it("采集：无 关键词/ 标签", () => {
		expect(classifyStage(note({ tags: ["普通"] }))).toBe(1);
	});
	it("陈旧：仅采集/归类 且 stale 时生效，且优先级低于产出/消化", () => {
		expect(classifyStage(note({ tags: ["关键词/联邦"], stale: true }))).toBe(5);
		expect(classifyStage(note({ tags: [], stale: true }))).toBe(5);
		expect(classifyStage(note({ inbound: 2, stale: true }))).toBe(4);
		expect(classifyStage(note({ read: true, stale: true }))).toBe(3);
	});
	it("inboundThreshold 可配", () => {
		expect(classifyStage(note({ inbound: 1 }), { inboundThreshold: 1 })).toBe(4);
	});
});

describe("知识地图 · buildDomainCards 聚合", () => {
	const notes: KmNote[] = [
		note({ path: "a", tags: ["关键词/联邦/制宪会议"], inbound: 3, wordCount: 200, createdTs: Date.UTC(2026, 0, 1) }),
		note({ path: "b", tags: ["关键词/联邦/州权"], read: true, wordCount: 300, createdTs: Date.UTC(2026, 1, 1) }),
		// 多领域：同时挂联邦与哲学
		note({ path: "c", tags: ["关键词/联邦/宪政", "关键词/哲学/康德"], inbound: 5, wordCount: 400, createdTs: Date.UTC(2026, 2, 1) }),
		note({ path: "d", tags: [], wordCount: 50, createdTs: Date.UTC(2026, 0, 1) }), // 无领域
	];

	const r = buildDomainCards(notes);

	it("总览统计", () => {
		expect(r.overview.totalDocs).toBe(4);
		expect(r.overview.totalWords).toBe(950);
		expect(r.overview.totalKeywordTags).toBe(4); // 联邦/制宪会议,联邦/州权,联邦/宪政,哲学/康德
		expect(r.overview.untaggedCount).toBe(1);
		expect(r.overview.untaggedPct).toBeCloseTo(0.25);
	});

	it("领域卡含无领域，且按文档数降序（多领域重复计数）", () => {
		const names = r.cards.map((c) => c.display);
		expect(names).toContain("联邦");
		expect(names).toContain("哲学");
		expect(names).toContain("无领域");
		const fed = r.cards.find((c) => c.display === "联邦")!;
		// a,b,c 都挂联邦 → 3 篇（多领域重叠，跨类可 > 总篇数）
		expect(fed.docCount).toBe(3);
		const phil = r.cards.find((c) => c.display === "哲学")!;
		expect(phil.docCount).toBe(1);
		const untagged = r.cards.find((c) => c.untagged)!;
		expect(untagged.docCount).toBe(1);
		expect(r.cards[0].docCount).toBeGreaterThanOrEqual(r.cards[1].docCount);
	});

	it("占比分母=全库文档数", () => {
		const fed = r.cards.find((c) => c.display === "联邦")!;
		expect(fed.pct).toBeCloseTo(3 / 4);
	});

	it("下一层级关键词（第2层）聚合", () => {
		const fed = r.cards.find((c) => c.display === "联邦")!;
		const kws = fed.keywords.map((k) => k.display).sort();
		expect(kws).toEqual(["制宪会议", "州权", "宪政"].sort());
		const consti = fed.keywords.find((k) => k.display === "制宪会议")!;
		expect(consti.docCount).toBe(1);
	});

	it("生命周期分布互斥且合计=该领域文档数", () => {
		const fed = r.cards.find((c) => c.display === "联邦")!;
		const sum = (Object.values(fed.stageCounts) as number[]).reduce((a, b) => a + b, 0);
		expect(sum).toBe(fed.docCount);
		expect(fed.stageCounts[4]).toBe(2); // a(inbound3) + c(inbound5)
		expect(fed.stageCounts[3]).toBe(1); // b(read)
	});

	it("无领域卡生命周期含陈旧（stale 采集）", () => {
		const untagged = r.cards.find((c) => c.untagged)!;
		const d = note({ path: "x", tags: [], stale: true });
		const r2 = buildDomainCards([d]);
		expect(r2.cards.find((c) => c.untagged)!.stageCounts[5]).toBe(1);
	});
});

describe("知识地图 · computeTrend", () => {
	it("上升", () => {
		expect(
			computeTrend([
				{ month: "2026-01", count: 1 },
				{ month: "2026-02", count: 3 },
				{ month: "2026-03", count: 6 },
			]),
		).toBe("up");
	});
	it("下降", () => {
		expect(
			computeTrend([
				{ month: "2026-01", count: 6 },
				{ month: "2026-02", count: 3 },
				{ month: "2026-03", count: 1 },
			]),
		).toBe("down");
	});
	it("平稳（波动小）", () => {
		expect(
			computeTrend([
				{ month: "2026-01", count: 5 },
				{ month: "2026-02", count: 5 },
				{ month: "2026-03", count: 5 },
			]),
		).toBe("flat");
	});
	it("单点 → flat", () => {
		expect(computeTrend([{ month: "2026-01", count: 3 }])).toBe("flat");
	});
});

describe("知识地图 · computeKeywordCooccurrence ⑤", () => {
	const notes: KmNote[] = [
		// 同篇挂 联邦/制宪会议 + 联邦/州权 → 二者共现
		note({ path: "a", tags: ["关键词/联邦/制宪会议", "关键词/联邦/州权"] }),
		// 同篇再挂 制宪会议 + 州权 → 共现累计到 2
		note({ path: "b", tags: ["关键词/联邦/制宪会议", "关键词/联邦/州权"] }),
		// 制宪会议 + 宪政（跨关键词，但同域）
		note({ path: "c", tags: ["关键词/联邦/制宪会议", "关键词/联邦/宪政"] }),
		// 跨域桥梁：联邦/制宪会议 + 经济/贸易
		note({ path: "d", tags: ["关键词/联邦/制宪会议", "关键词/经济/贸易"] }),
		// 仅制宪会议，无伙伴
		note({ path: "e", tags: ["关键词/联邦/制宪会议"] }),
	];

	it("共现按篇去重、同篇重复只计一次", () => {
		const co = computeKeywordCooccurrence(notes, 10, 1);
		// 「制宪会议 × 州权」应在 a、b 两篇共现 = 2
		const pair = co.find(
			(p) => (p.a === "制宪会议" && p.b === "州权") || (p.a === "州权" && p.b === "制宪会议"),
		);
		expect(pair?.count).toBe(2);
	});

	it("默认 minCount=2 过滤掉仅出现 1 次的对（如 制宪会议×宪政、制宪会议×贸易）", () => {
		const co = computeKeywordCooccurrence(notes, 10);
		expect(co.every((p) => p.count >= 2)).toBe(true);
		expect(co.length).toBe(1);
	});

	it("minCount=1 时返回全部共现对并降序", () => {
		const co = computeKeywordCooccurrence(notes, 10, 1);
		// 制宪会议 与 州权(2)/宪政(1)/贸易(1) 共现；州权与制宪会议已合并；宪政/贸易各1
		// 期望：制宪会议×州权(count2) 排第一，其余 count1
		expect(co[0].count).toBe(2);
		const counts = co.map((p) => p.count);
		expect(counts).toEqual([...counts].sort((x, y) => y - x));
	});

	it("记录所属领域，跨域对可识别", () => {
		const co = computeKeywordCooccurrence(notes, 10, 1);
		// 注意：count 最高的 制宪会议×州权 是同域（联邦），要先定位到含「贸易」的跨域对
		const cross = co.find((p) => p.a === "贸易" || p.b === "贸易");
		expect(cross).toBeTruthy();
		// 跨域：制宪会议(联邦) × 贸易(经济)
		const domains = [cross!.domainA, cross!.domainB].filter(Boolean).sort();
		expect(domains).toEqual(["经济", "联邦"]);
	});

	it("notesCooccurring 找出同时含两关键词的笔记（按路径排序）", () => {
		expect(notesCooccurring(notes, "制宪会议", "州权")).toEqual(["a", "b"]);
		expect(notesCooccurring(notes, "制宪会议", "贸易")).toEqual(["d"]);
		// 大小写/空白归一后仍能命中
		expect(notesCooccurring(notes, " 制宪会议 ", "州权")).toEqual(["a", "b"]);
	});
});

describe("知识地图 · 关键词词云（⑥）", () => {
	const notes: KmNote[] = [
		note({ path: "a", tags: ["关键词/联邦/制宪会议"], wordCount: 200, createdTs: Date.UTC(2026, 0, 5) }),
		// 同篇重复同一关键词只计一次
		note({
			path: "b",
			tags: ["关键词/联邦/制宪会议", "关键词/联邦/制宪会议", "关键词/哲学/康德"],
			wordCount: 300,
			createdTs: Date.UTC(2026, 1, 5),
		}),
		// 无 关键词/ 标签 → 不进词云、也不贡献月份
		note({ path: "c", tags: ["普通标签"], createdTs: Date.UTC(2026, 1, 6) }),
		// 只有领域层（无第 2 层）→ 不进词云
		note({ path: "d", tags: ["关键词/经济"], createdTs: Date.UTC(2026, 0, 9) }),
	];

	it("keywordMonths 只统计带 关键词/ 标签笔记的创建月份，升序", () => {
		expect(keywordMonths(notes)).toEqual(["2026-01", "2026-02"]);
	});

	it("computeKeywordCloud(null)：按文档数聚合、同篇去重、带领域与完整标签", () => {
		const cloud = computeKeywordCloud(notes, null);
		expect(cloud.map((c) => c.display)).toEqual(["制宪会议", "康德"]);
		const top = cloud[0];
		expect(top.keyword).toBe("制宪会议");
		expect(top.docCount).toBe(2);
		expect(top.wordCount).toBe(500);
		expect(top.tag).toBe("关键词/联邦/制宪会议");
		expect(top.domain).toBe("联邦");
		// 无第 2 层的「关键词/经济」不产生词云条目
		expect(cloud.find((c) => c.display === "经济")).toBeUndefined();
	});

	it("computeKeywordCloud(month)：只计创建于该月的笔记", () => {
		const jan = computeKeywordCloud(notes, "2026-01");
		expect(jan).toHaveLength(1);
		expect(jan[0].display).toBe("制宪会议");
		expect(jan[0].docCount).toBe(1);
		const feb = computeKeywordCloud(notes, "2026-02");
		expect(feb.map((c) => c.display).sort()).toEqual(["制宪会议", "康德"]);
	});
});

describe("知识地图 · 各领域增长序列（多重折线图数据层）", () => {
	const cards = [
		{
			key: "a",
			display: "甲",
			docCount: 3,
			monthly: [
				{ month: "2026-01", count: 1 },
				{ month: "2026-03", count: 2 },
			],
		},
		{
			key: "b",
			display: "乙",
			docCount: 2,
			monthly: [
				{ month: "2026-02", count: 1 },
				{ month: "2026-03", count: 1 },
			],
		},
	];

	it("月份轴取并集并升序（各领域只含有数据的月份，必须对齐补零）", () => {
		const r = buildDomainGrowthSeries(cards, "monthly");
		expect(r.months).toEqual(["2026-01", "2026-02", "2026-03"]);
	});

	it("monthly：对齐补零，缺失月为 0", () => {
		const r = buildDomainGrowthSeries(cards, "monthly");
		expect(r.series[0].values).toEqual([1, 0, 2]);
		expect(r.series[1].values).toEqual([0, 1, 1]);
	});

	it("cumulative：前缀和（存量）", () => {
		const r = buildDomainGrowthSeries(cards, "cumulative");
		expect(r.series[0].values).toEqual([1, 1, 3]);
		expect(r.series[1].values).toEqual([0, 1, 2]);
	});

	it("series 带 key/display/total，颜色由调用方填（core 不碰颜色）", () => {
		const r = buildDomainGrowthSeries(cards, "monthly");
		expect(r.series.map((s) => [s.key, s.display, s.total])).toEqual([
			["a", "甲", 3],
			["b", "乙", 2],
		]);
		expect(r.series[0].color).toBe("");
	});

	it("空输入不崩：月份轴与序列均为空", () => {
		const r = buildDomainGrowthSeries([], "monthly");
		expect(r.months).toEqual([]);
		expect(r.series).toEqual([]);
	});

	// 2026-10-28 · 验收 BH-41：单月数据必须补成两点，否则 polyline 只有一条坐标、折线画不出来
	// （用户报「折线图为空但数值非空」）。旧断言锁的是「等长 1」这个 bug 行为，已改。
	it("单一月份：向前补一个月，凑成两点保证折线可见", () => {
		const one = [{ key: "x", display: "X", docCount: 5, monthly: [{ month: "2026-05", count: 5 }] }];
		const r = buildDomainGrowthSeries(one, "monthly");
		expect(r.months).toEqual(["2026-04", "2026-05"]);
		expect(r.series[0].values).toEqual([0, 5]);
	});

	it("月份有空洞时补零对齐（不能只有有数据的月份）", () => {
		const c = [{ key: "x", display: "X", docCount: 3, monthly: [
			{ month: "2026-01", count: 1 },
			{ month: "2026-03", count: 2 },
		] }];
		const r = buildDomainGrowthSeries(c, "monthly");
		expect(r.months).toEqual(["2026-01", "2026-02", "2026-03"]);
		expect(r.series[0].values).toEqual([1, 0, 2]);
	});
});

describe("知识地图 · 矩形树图 buildKmTreemap", () => {
	const notes: KmNote[] = [
		// 联邦：3 个关键词 6 篇
		note({ path: "f1", tags: ["关键词/联邦/制宪会议"], wordCount: 100 }),
		note({ path: "f2", tags: ["关键词/联邦/制宪会议"], wordCount: 100 }),
		note({ path: "f3", tags: ["关键词/联邦/制宪会议"], wordCount: 100 }),
		note({ path: "f4", tags: ["关键词/联邦/州权"], wordCount: 100 }),
		note({ path: "f5", tags: ["关键词/联邦/州权"], wordCount: 100 }),
		note({ path: "f6", tags: ["关键词/联邦/宪政"], wordCount: 100 }),
		// 哲学：2 个关键词 3 篇
		note({ path: "p1", tags: ["关键词/哲学/康德"], wordCount: 100 }),
		note({ path: "p2", tags: ["关键词/哲学/康德"], wordCount: 100 }),
		note({ path: "p3", tags: ["关键词/哲学/黑格尔"], wordCount: 100 }),
		// 历史：只有两层（无第 2 层关键词）
		note({ path: "h1", tags: ["关键词/历史"], wordCount: 100 }),
		// 无领域
		note({ path: "u1", tags: [], wordCount: 100 }),
	];
	const cards = buildDomainCards(notes).cards;

	it("领域 → 关键词两层结构：按篇数降序、无领域在末尾、children 带过滤键", () => {
		const nodes = buildKmTreemap(cards);
		const named = nodes.filter((n) => !n.untagged && !n.merged);
		expect(named.map((n) => n.display)).toEqual(["联邦", "哲学", "历史"]);
		expect(nodes[nodes.length - 1].untagged).toBe(true);
		const fed = named[0];
		expect(fed.docCount).toBe(6);
		expect(fed.wordCount).toBe(600);
		expect(fed.children.map((c) => c.display)).toEqual(["制宪会议", "州权", "宪政"]);
		expect(fed.children[0].docCount).toBe(3);
		expect(fed.children[0].wordCount).toBe(300);
		// 弹窗过滤键：领域 + 关键词都在节点上（视图层零额外推断）
		expect(fed.children[0].domainKey).toBe("联邦");
		expect(fed.children[0].domainDisplay).toBe("联邦");
		expect(fed.children[0].keywordKey).toBe("制宪会议");
	});

	it("两层标签（无第 2 层）的领域：计 1 篇、children 空、可点", () => {
		const nodes = buildKmTreemap(cards);
		const hist = nodes.find((n) => n.display === "历史")!;
		expect(hist.docCount).toBe(1);
		expect(hist.children).toEqual([]);
		expect(hist.merged).toBe(false);
		expect(hist.keywordKey).toBeNull();
	});

	it("无领域节点：domainKey=__untagged__、无 children、可点", () => {
		const nodes = buildKmTreemap(cards);
		const un = nodes.find((n) => n.untagged)!;
		expect(un.docCount).toBe(1);
		expect(un.domainKey).toBe("__untagged__");
		expect(un.keywordKey).toBeNull();
		expect(un.children).toEqual([]);
	});

	it("关键词超上限合并「其他 N 个」：篇数=长尾合计、merged、keywordKey=null", () => {
		const nodes = buildKmTreemap(cards, { maxKeywords: 2 });
		const fed = nodes.find((n) => n.display === "联邦")!;
		expect(fed.children.map((c) => c.display)).toEqual(["制宪会议", "州权", "其他 1 个"]);
		const other = fed.children[2];
		expect(other.merged).toBe(true);
		expect(other.docCount).toBe(1); // 宪政
		expect(other.wordCount).toBe(100);
		expect(other.keywordKey).toBeNull();
		expect(other.domainKey).toBe("联邦"); // 仍归属该领域（tooltip 用）
	});

	it("领域超上限合并「其他 N 个领域」：篇数=其余领域合计、不可点", () => {
		const nodes = buildKmTreemap(cards, { maxDomains: 2 });
		const merged = nodes.find((n) => n.key === "__other_domains__")!;
		expect(merged.display).toBe("其他 1 个领域");
		expect(merged.docCount).toBe(1); // 历史
		expect(merged.domainKey).toBeNull();
		expect(merged.children).toEqual([]);
		// 顺序：被展示的领域在前，合并块与无领域殿后
		expect(nodes.map((n) => n.display)).toEqual(["联邦", "哲学", "其他 1 个领域", "无领域"]);
	});

	it("空库（含无领域 0 篇）返回空数组（视图层改走整幅空态）", () => {
		expect(buildKmTreemap(buildDomainCards([]).cards)).toEqual([]);
	});
});

describe("2026-11-27 领域直属文件 + 列表呼吸感", () => {
	const fs = require("fs");
	const path = require("path");
	const viewSrc = fs.readFileSync(
		path.resolve(__dirname, "../views/knowledge-map-view.ts"), "utf8",
	).replace(/\r\n/g, "\n");
	const css = fs.readFileSync(
		path.resolve(__dirname, "../styles.css"), "utf8",
	).replace(/\r\n/g, "\n");

	it("领域卡在无二级关键词时仍渲染直属文件（不再只给空态）", () => {
		expect(viewSrc).toContain("领域直属 · ${fmtCount(direct.length)} 篇");
		expect(viewSrc).toMatch(/!!keywordOf\(t, roots\)/);
		// renderKmFileList 会 empty 容器，必须用独立子容器
		expect(viewSrc).toContain("vc-km-direct-list");
	});

	it("文件列表 8px 间距 + 标题正文色 + 元信息 4px 下移", () => {
		expect(css).toMatch(/\.vc-km-file-list \{[^}]*gap: var\(--vc-space-8\)/);
		expect(css).toMatch(/\.vc-km-file \{[^}]*color: var\(--text-normal\)/);
		expect(css).toMatch(/\.vc-km-file-meta \{[^}]*margin-top: var\(--vc-space-4\)/);
	});
});
