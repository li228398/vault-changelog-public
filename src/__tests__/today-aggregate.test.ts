/**
 * 「今天」总入口 · 聚合纯逻辑护栏（2026-11-18）
 * 用户诉求"记不住 48 视图、找不到指挥中心"。守住：逾期/今日到期优先、去重、分段、上限、一句话摘要。
 */
import {
	aggregateToday,
	rankTasks,
	rankChanges,
	dedupeBy,
	isUrgentTask,
	type TodayInput,
	type TodayTaskInput,
} from "../core/today-aggregate";

const T = "2026-11-18";
const task = (over: Partial<TodayTaskInput> & { key: string }): TodayTaskInput => ({
	kind: "todo",
	path: `笔记/${over.key}.md`,
	title: over.key,
	...over,
});

describe("isUrgentTask", () => {
	it("逾期或今天到期才算要紧；其它日期/无日期不算", () => {
		expect(isUrgentTask(task({ key: "a", overdue: true }), T)).toBe(true);
		expect(isUrgentTask(task({ key: "b", due: "2026-11-18" }), T)).toBe(true);
		expect(isUrgentTask(task({ key: "c", due: "2026-11-18T20:00" }), T)).toBe(true);
		expect(isUrgentTask(task({ key: "d", due: "2026-11-20" }), T)).toBe(false);
		expect(isUrgentTask(task({ key: "e" }), T)).toBe(false);
	});
});

describe("rankTasks", () => {
	it("逾期 → 今日到期 → 有日期 → 无日期", () => {
		const ranked = rankTasks(
			[
				task({ key: "none" }),
				task({ key: "future", due: "2026-11-20" }),
				task({ key: "today", due: T }),
				task({ key: " overdue", overdue: true }),
			],
			T,
		);
		expect(ranked.map((t) => t.key)).toEqual([" overdue", "today", "future", "none"]);
	});
});

describe("rankChanges / dedupeBy", () => {
	it("变动按净字数绝对值降序", () => {
		const r = rankChanges([
			{ path: "a.md", status: "modified", netWords: 5 },
			{ path: "b.md", status: "modified", netWords: -120 },
			{ path: "c.md", status: "added", netWords: 60 },
		]);
		expect(r.map((x) => x.path)).toEqual(["b.md", "c.md", "a.md"]);
	});

	it("去重保留首次", () => {
		expect(dedupeBy([1, 2, 2, 3, 1], (x) => String(x))).toEqual([1, 2, 3]);
	});
});

describe("aggregateToday", () => {
	const input = (): TodayInput => ({
		today: T,
		tasks: [
			task({ key: "overdue", title: "交稿", overdue: true, due: "2026-11-15", kind: "todo" }),
			task({ key: "today", title: "读书计划", due: T, kind: "plan" }),
			task({ key: "later", title: "整理收件箱", kind: "capture" }),
		],
		changes: [
			{ path: "笔记/大改.md", status: "modified", netWords: 200 },
			{ path: "笔记/新建.md", status: "added", netWords: 30 },
		],
		links: [
			{ path: "a.md", line: 3, title: "星标块", subtitle: "星标高亮块", kind: "star" },
			{ path: "b.md", line: 1, title: "收藏标题", subtitle: "收藏大纲", kind: "bookmark" },
		],
	});

	it("分四段且顺序：要紧 → 变动 → 联动 → 其它", () => {
		const r = aggregateToday(input());
		expect(r.sections.map((s) => s.id)).toEqual(["urgent", "changes", "links", "later"]);
		// 焦点（交稿）已由「今日一题」单独占位，清单里不再重复
		expect(r.sections[0].entries[0].title).toBe("读书计划");
		expect(r.sections[0].entries[0].badge).toBe("今天到期");
		expect(r.sections[1].entries[0].title).toBe("大改.md");
	});

	it("counts 与封面开场白来自真实数量", () => {
		const r = aggregateToday(input());
		expect(r.counts).toEqual({ urgent: 2, dueToday: 1, changes: 2, links: 2 });
		expect(r.cover.line).toContain("1 件已经过期");
	});

	it("每节受 perSection 上限约束", () => {
		const many: TodayInput = {
			today: T,
			tasks: Array.from({ length: 20 }, (_, i) => task({ key: `t${i}` })),
			changes: [],
			links: [],
		};
		const r = aggregateToday(many, { perSection: 3 });
		expect(r.sections[0].entries.length).toBeLessThanOrEqual(3);
	});

	it("空输入 → empty=true 且有人话开场", () => {
		const r = aggregateToday({ today: T, tasks: [], changes: [], links: [] });
		expect(r.empty).toBe(true);
		expect(r.cover.line).toContain("空着");
		expect(r.sections).toHaveLength(0);
		expect(r.focus).toBeNull();
	});

	it("重复任务 key 只保留一条", () => {
		const r = aggregateToday({
			today: T,
			tasks: [task({ key: "dup", title: "第一次" }), task({ key: "dup", title: "第二次" })],
			changes: [],
			links: [],
		});
		const all = r.sections.flatMap((s) => s.entries);
		expect(all.filter((e) => e.key === "task:dup")).toHaveLength(1);
	});

	it("不修改入参（纯函数）", () => {
		const inp = input();
		const snapshot = JSON.stringify(inp);
		aggregateToday(inp);
		expect(JSON.stringify(inp)).toBe(snapshot);
	});
});

describe("今日一题 pickFocus", () => {
	it("逾期最久的排第一，理由说得出逾期天数", () => {
		const r = aggregateToday({
			today: T,
			tasks: [
				task({ key: "recent", title: "上周欠的", due: "2026-11-16", overdue: true }),
				task({ key: "old", title: "很久以前欠的", due: "2026-11-01", overdue: true }),
				task({ key: "today", title: "今天到期", due: T }),
			],
			changes: [],
			links: [],
		});
		expect(r.focus?.entry.title).toBe("很久以前欠的");
		expect(r.focus?.kind).toBe("overdue");
		expect(r.focus?.reason).toContain("17 天");
		expect(r.focusCandidates.map((f) => f.entry.title)).toEqual([
			"很久以前欠的",
			"上周欠的",
			"今天到期",
		]);
	});

	it("没有欠账时，收件箱积压会成为一个判断（理由带总数）", () => {
		const r = aggregateToday({
			today: T,
			tasks: [
				task({ key: "c1", kind: "capture", title: "第一篇" }),
				task({ key: "c2", kind: "capture", title: "第二篇" }),
				task({ key: "c3", kind: "capture", title: "第三篇" }),
			],
			changes: [],
			links: [],
		});
		expect(r.focus?.kind).toBe("capture");
		expect(r.focus?.reason).toContain("3 篇");
		expect(r.focus?.cta).toBe("去归位");
	});

	it("只有改动时，把「趁热收尾」作为一题，指向改动最大那篇", () => {
		const r = aggregateToday({
			today: T,
			tasks: [],
			changes: [
				{ path: "a.md", status: "modified", netWords: 10 },
				{ path: "b.md", status: "modified", netWords: 300 },
			],
			links: [],
		});
		expect(r.focus?.entry.title).toBe("b.md");
		expect(r.focus?.kind).toBe("writing");
		expect(r.focus?.reason).toContain("300 字");
	});

	it("焦点那条不会在清单里重复出现", () => {
		const r = aggregateToday({
			today: T,
			tasks: [
				task({ key: "overdue", title: "交稿", overdue: true, due: "2026-11-15" }),
				task({ key: "later", title: "整理收件箱", kind: "capture" }),
			],
			changes: [{ path: "笔记/大改.md", status: "modified", netWords: 200 }],
			links: [],
		});
		const all = r.sections.flatMap((s) => s.entries).map((e) => e.key);
		expect(r.focus?.entry.key).toBe("task:overdue");
		expect(all).not.toContain("task:overdue");
	});
});

describe("封面 cover", () => {
	const base = { tasks: [], changes: [], links: [] as TodayInput["links"], today: T };

	it("时段决定问候，深夜不催人", () => {
		expect(aggregateToday({ ...base, hour: 8 }).cover.greeting).toBe("早上好");
		expect(aggregateToday({ ...base, hour: 14 }).cover.greeting).toBe("下午好");
		expect(aggregateToday({ ...base, hour: 20 }).cover.greeting).toBe("晚上好");
		expect(aggregateToday({ ...base, hour: 1 }).cover.greeting).toBe("夜深了");
		expect(aggregateToday({ ...base, hour: 1 }).cover.line).toContain("夜深了");
	});

	it("日期与星期来自 today，非法输入不崩", () => {
		const c = aggregateToday({ ...base, today: "2026-11-20" }).cover;
		expect(c.date).toBe("11 月 20 日");
		expect(c.weekday).toBe("星期五");
		const bad = aggregateToday({ ...base, today: "坏日期" }).cover;
		expect(bad.date).toBe("坏日期");
	});
});

describe("近来 recent（第五层）", () => {
	const days = (n: number, v: number, changes = 1) =>
		Array.from({ length: n }, (_, i) => ({
			day: `2026-11-${String(i + 1).padStart(2, "0")}`,
			netWords: v,
			changes,
		}));

	const base = { today: T, tasks: [], changes: [], links: [] };

	it("只取最近 14 天，合计与前后对比都算对", () => {
		const r = aggregateToday({
			...base,
			recent: [...days(14, 100), ...days(14, 150)],
			prevNetTotal: 1400,
			vaultNotes: 1734,
			staleNotes: 312,
		});
		expect(r.recent?.days).toHaveLength(14);
		expect(r.recent?.total).toBe(2100);
		expect(r.recent?.prevTotal).toBe(1400);
		expect(r.recent?.deltaPct).toBe(50);
		expect(r.recent?.line).toContain("2,100");
		expect(r.recent?.line).toContain("多 50%");
	});

	it("没有对比基线时不硬凑百分比", () => {
		const r = aggregateToday({ ...base, recent: days(14, 80), prevNetTotal: 0 });
		expect(r.recent?.deltaPct).toBeNull();
		expect(r.recent?.line).toContain("1,120");
		expect(r.recent?.line).not.toContain("%");
	});

	it("变化不到 5% 说「差不多」，别拿噪声当趋势", () => {
		const r = aggregateToday({ ...base, recent: days(14, 100), prevNetTotal: 1380 });
		expect(r.recent?.line).toContain("差不多");
	});

	it("两周都没动也说清楚，不摆一条假走势", () => {
		const r = aggregateToday({ ...base, recent: days(14, 0, 0), prevNetTotal: 0, vaultNotes: 20 });
		expect(r.recent?.total).toBe(0);
		expect(r.recent?.line).toContain("没有明显改动");
		expect(r.recent?.sub).toContain("0/14 天有改动");
	});

	it("全库坐标写进小字：活跃天数 / 篇数 / 陈旧数", () => {
		const mixed = [...days(7, 50), ...days(7, 0, 0)];
		const r = aggregateToday({ ...base, recent: mixed, vaultNotes: 1734, staleNotes: 312 });
		expect(r.recent?.activeDays).toBe(7);
		expect(r.recent?.sub).toBe("7/14 天有改动 · 全库 1,734 篇 · 312 篇一年没动");
	});

	it("取数失败（没有 recent）就返回 null，整层隐藏", () => {
		const r = aggregateToday(base);
		expect(r.recent).toBeNull();
	});
});

describe("体温 vitals", () => {
	it("净字数与改动篇数从 changes 兜底，取数层的阅读/连续原样带入", () => {
		const r = aggregateToday({
			today: T,
			tasks: [],
			changes: [
				{ path: "a.md", status: "modified", netWords: 120 },
				{ path: "b.md", status: "modified", netWords: -20 },
			],
			links: [],
			vitals: { readingSecs: 1560, readingNotes: 2, streak: 23, best: 30, prevNetWords: 60 },
		});
		expect(r.vitals.netWords).toBe(100);
		expect(r.vitals.changedFiles).toBe(2);
		expect(r.vitals.readingSecs).toBe(1560);
		expect(r.vitals.streak).toBe(23);
		expect(r.vitals.prevNetWords).toBe(60);
	});

	it("没有取数层时阅读/连续为 0（UI 自己隐藏），不会算出 NaN", () => {
		const r = aggregateToday({ today: T, tasks: [], changes: [], links: [] });
		expect(r.vitals.readingSecs).toBe(0);
		expect(r.vitals.streak).toBe(0);
		expect(Number.isNaN(r.vitals.netWords)).toBe(false);
	});
});
