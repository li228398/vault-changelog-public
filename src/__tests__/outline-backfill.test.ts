// 大纲补录：最容易错的日子窗口 / 去重 / 封顶逻辑（纯函数）。
import { planBackfill, groupByDate } from "../core/outline-backfill";

const opts = { from: "2026-10-17", to: "2026-10-23" };

describe("planBackfill：补录计划", () => {
	it("窗口内的缺口进入计划", () => {
		const plan = planBackfill(
			[{ path: "A.md", dates: new Map([["标题一", "2026-10-21"]]) }],
			() => false,
			opts,
		);
		expect(plan).toEqual([{ date: "2026-10-21", path: "A.md", title: "标题一" }]);
	});

	it("窗口外（更早/更晚）不补", () => {
		const plan = planBackfill(
			[
				{
					path: "A.md",
					dates: new Map([
						["旧", "2026-10-01"],
						["未来", "2026-11-01"],
					]),
				},
			],
			() => false,
			opts,
		);
		expect(plan).toEqual([]);
	});

	it("已有条目的（同日期+同文件+同标题）不补", () => {
		const plan = planBackfill(
			[{ path: "A.md", dates: new Map([["已有", "2026-10-20"]]) }],
			(date, path, title) => date === "2026-10-20" && path === "A.md" && title === "已有",
			opts,
		);
		expect(plan).toEqual([]);
	});

	it("同一天同一文件的不同标题都要补（按标题排序）", () => {
		const plan = planBackfill(
			[{ path: "A.md", dates: new Map([["乙", "2026-10-20"], ["甲", "2026-10-20"]]) }],
			() => false,
			opts,
		);
		expect(plan.map((p) => p.title)).toEqual(["甲", "乙"]);
	});

	it("非法日期与空标题跳过", () => {
		const plan = planBackfill(
			[{ path: "A.md", dates: new Map([["坏", "not-a-date"], ["", "2026-10-20"]]) }],
			() => false,
			opts,
		);
		expect(plan).toEqual([]);
	});

	it("封顶 cap：默认 200，超出截断", () => {
		const dates = new Map<string, string>();
		for (let i = 0; i < 250; i++) dates.set(`标题${String(i).padStart(3, "0")}`, "2026-10-20");
		const plan = planBackfill([{ path: "A.md", dates }], () => false, opts);
		expect(plan).toHaveLength(200);
		const small = planBackfill([{ path: "A.md", dates }], () => false, { ...opts, cap: 5 });
		expect(small).toHaveLength(5);
	});

	it("结果按日期升序（预览按天分组才对）", () => {
		const plan = planBackfill(
			[
				{ path: "A.md", dates: new Map([["x", "2026-10-22"]]) },
				{ path: "B.md", dates: new Map([["y", "2026-10-19"]]) },
			],
			() => false,
			opts,
		);
		expect(plan.map((p) => p.date)).toEqual(["2026-10-19", "2026-10-22"]);
	});
});

describe("groupByDate：按天分组", () => {
	it("相邻同日期合并成一组，顺序保持日期升序", () => {
		const groups = groupByDate([
			{ date: "2026-10-19", path: "A.md", title: "a" },
			{ date: "2026-10-19", path: "B.md", title: "b" },
			{ date: "2026-10-21", path: "A.md", title: "c" },
		]);
		expect(groups.map((g) => g.date)).toEqual(["2026-10-19", "2026-10-21"]);
		expect(groups[0].items).toHaveLength(2);
		expect(groups[1].items).toHaveLength(1);
	});

	it("空输入 → 空分组", () => {
		expect(groupByDate([])).toEqual([]);
	});
});
