import {
	buildDomainSummary,
	groupByDateDesc,
	UNASSIGNED_DOMAIN,
} from "../core/domain-summary";

const domains = [
	{ id: "d-1", name: "联邦司法" },
	{ id: "d-2", name: "政治学" },
	{ id: "d-3", name: "联邦法院", mergedInto: "d-1" },
];

const doc = [
	"# 联邦司法",
	"%%hd-domain:d-1%%",
	"## 文章A",
	"### 小节（H3 也算条目）",
	"## 文章B",
	"",
	"# 合并过的领域",
	"%%hd-domain:d-3%%",
	"## 文章C",
	"",
	"# 普通 H1（没标记）",
	"## 文章D",
	"",
	"```md",
	"## 代码块里的假标题",
	"```",
].join("\n");

describe("S3 领域汇总（按向上最近 H1 归属）", () => {
	it("带标记的 H1 下的 H2/H3 归到领域，H3 也算条目", () => {
		const s = buildDomainSummary([{ path: "A.md", text: doc }], domains);
		expect(s.groups["d-1"].map((e) => e.title)).toEqual([
			"文章A", "小节（H3 也算条目）", "文章B", "文章C",
		]);
		expect(s.totals["d-1"]).toEqual({ files: 1, items: 4 });
	});

	it("合并过的领域归到最终目标，不会另开一桶", () => {
		const s = buildDomainSummary([{ path: "A.md", text: doc }], domains);
		expect(s.groups["d-3"]).toEqual([]);
		expect(s.names["d-1"]).toBe("联邦司法");
	});

	it("没有领域标记的 H1 进「未归领域」，代码块里的标题不算", () => {
		const s = buildDomainSummary([{ path: "A.md", text: doc }], domains);
		expect(s.groups[UNASSIGNED_DOMAIN].map((e) => e.title)).toEqual(["文章D"]);
		expect(s.names[UNASSIGNED_DOMAIN]).toBe("未归领域");
		expect(s.entries.some((e) => e.title === "代码块里的假标题")).toBe(false);
	});

	it("跨文件累计篇数，行号是 0 基", () => {
		const s = buildDomainSummary([
			{ path: "A.md", text: doc },
			{ path: "B.md", text: "# 联邦司法\n%%hd-domain:d-1%%\n## 文章E" },
		], domains);
		expect(s.totals["d-1"]).toEqual({ files: 2, items: 5 });
		expect(s.groups["d-1"][0].line).toBe(2);
	});
});

describe("S3 按日期看本文档（事件转置）", () => {
	it("1 号 10 篇 / 3 号 2 篇 / 5 号 5 篇，降序且合计不丢", () => {
		const items = [
			...Array.from({ length: 10 }, (_, i) => ({ date: "2026-11-01", n: i })),
			...Array.from({ length: 2 }, (_, i) => ({ date: "2026-11-03", n: i })),
			...Array.from({ length: 5 }, (_, i) => ({ date: "2026-11-05", n: i })),
		];
		const groups = groupByDateDesc(items, (x) => x.date);
		expect(groups.map((g) => [g.date, g.items.length])).toEqual([
			["2026-11-05", 5], ["2026-11-03", 2], ["2026-11-01", 10],
		]);
		expect(groups.reduce((n, g) => n + g.items.length, 0)).toBe(17);
	});

	it("缺日期的条目单独归到「（无日期）」，不丢", () => {
		const groups = groupByDateDesc([{ date: "" }, { date: "2026-11-01" }], (x) => x.date);
		expect(groups.map((g) => g.date)).toEqual(["2026-11-01", "（无日期）"]);
	});
});
