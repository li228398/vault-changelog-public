import {
	matchesSource,
	filterBySource,
	sortCards,
	groupCards,
	normFolderPath,
	collapseKeepKeys,
	createdDayKey,
	wordBandLabel,
	readingDateBuckets,
	topFolderGroups,
	type CardItem,
	USAGE_FREQ_MIN,
	USAGE_IDLE_DAYS,
} from "../core/card-source";

const DAY = 86_400_000;
const NOW = new Date(2026, 9, 12, 12, 0, 0).getTime();

function item(over: Partial<CardItem> = {}): CardItem {
	return {
		path: "a.md",
		title: "a",
		folder: "",
		mtime: 0,
		ctime: 0,
		words: 0,
		readingStatus: "未读",
		read: false,
		startDate: "",
		planDate: "",
		overdue: false,
		incompletePct: -1,
		taskTotal: 0,
		taskOpen: 0,
		tags: [],
		props: {},
		refs: 0,
		usageCount: 0,
		usageLast: 0,
		usageToday: 0,
		...over,
	};
}

describe("normFolderPath：库根归一化（2026-10-12 导航栏空白血案回归）", () => {
	it("库根 TFolder.path 是 '/'，归一为 ''", () => {
		expect(normFolderPath("/")).toBe("");
		expect(normFolderPath("")).toBe("");
	});

	it("首尾斜杠都去掉，中间路径不受影响", () => {
		expect(normFolderPath("a/b")).toBe("a/b");
		expect(normFolderPath("/a/b/")).toBe("a/b");
		expect(normFolderPath("//a//b//")).toBe("a/b");
	});

	it("建树不产出空标签节点（空白行的直接成因）", () => {
		// 复刻 folderTree 的建树口径：按 '/' 切段、每段当 label。
		// 归一前 "/".split("/") = ["",""] → 会造出两个标签为空的行。
		const labels: string[] = [];
		for (const raw of ["/", "", "/a/b", "a/b", "//a//b//", "a/"]) {
			for (const seg of normFolderPath(raw).split("/").filter(Boolean)) labels.push(seg);
		}
		expect(labels).not.toContain("");
		expect(labels).toEqual(["a", "b", "a", "b", "a", "b", "a"]);
	});

	it("库根笔记不再匹配任何具体文件夹（原先 '/' 会造出语义错乱的隐形行）", () => {
		const root = item({ folder: normFolderPath("/") });
		expect(root.folder).toBe("");
		expect(matchesSource(root, { kind: "folder", value: "x" })).toBe(false);
		expect(matchesSource(root, { kind: "folder", value: "x", includeSubs: true })).toBe(false);
		// 库根仍属于「全部」口径
		expect(matchesSource(root, { kind: "folder", value: "" })).toBe(true);
	});
});

describe("collapseKeepKeys：折叠全部时保留选中项祖先链", () => {
	it("深层选中项 → 保留各级祖先 + 所在分区", () => {
		const keep = collapseKeepKeys({ kind: "folder", value: "a/b/c" });
		expect([...keep].sort()).toEqual(["folder", "folder:a", "folder:a/b"]);
	});

	it("顶层选中项 → 只保留所在分区", () => {
		expect([...collapseKeepKeys({ kind: "tag", value: "t" })]).toEqual(["tag"]);
	});

	it("全库 / 工作轨迹等无层级来源 → 不保留任何祖先", () => {
		expect(collapseKeepKeys({ kind: "all" }).size).toBe(0);
		expect(collapseKeepKeys({ kind: "usage", value: "today" }).size).toBe(0);
	});
});

describe("readingDateBuckets：在读的年月日三层分组（固定三层，2026-10-13 用户要求）", () => {
	const mk = (startDate: string): CardItem => item({ startDate, readingStatus: "在读" });

	it("同月同日 → 年/月/日三层齐全（不再为同一年省掉年层）", () => {
		const b = readingDateBuckets([mk("2026-10-12"), mk("2026-10-12")]);
		expect(b.map((x) => x.key)).toEqual(["y:2026", "m:2026-10", "d:2026-10-12"]);
		expect(b.map((x) => x.label)).toEqual(["2026年", "10月", "12日"]);
		expect(b[2].items.length).toBe(2);
	});

	it("跨月同年 → 月按新到旧、日挂在各月之下", () => {
		const b = readingDateBuckets([mk("2026-10-12"), mk("2026-09-01")]);
		expect(b.map((x) => x.key)).toEqual(["y:2026", "m:2026-10", "d:2026-10-12", "m:2026-09", "d:2026-09-01"]);
		expect(b.map((x) => x.label)).toEqual(["2026年", "10月", "12日", "9月", "1日"]);
	});

	it("跨年 → 年/月/日三层齐全，且新的在前", () => {
		const b = readingDateBuckets([mk("2025-03-05"), mk("2026-10-12")]);
		expect(b.map((x) => x.key)).toEqual([
			"y:2026",
			"m:2026-10",
			"d:2026-10-12",
			"y:2025",
			"m:2025-03",
			"d:2025-03-05",
		]);
	});

	it("没有开始日期的旧数据归到「未标日期」，不丢笔记", () => {
		const b = readingDateBuckets([mk("2026-10-12"), mk("")]);
		expect(b.map((x) => x.key)).toEqual(["y:2026", "m:2026-10", "d:2026-10-12", "__none__"]);
		expect(b[3].label).toBe("未标日期");
		expect(b[3].items.length).toBe(1);
	});
});

describe("topFolderGroups：按顶层文件夹归组", () => {
	it("按篇数降序；库根显示为「库根」", () => {
		const g = topFolderGroups([
			item({ folder: "a/b" }),
			item({ folder: "a/c" }),
			item({ folder: "z" }),
			item({ folder: "" }),
		]);
		expect(g).toEqual([
			{ label: "a", value: "a", count: 2 },
			{ label: "库根", value: "", count: 1 },
			{ label: "z", value: "z", count: 1 },
		]);
	});
});

describe("card-source 范围匹配", () => {
	it("usage created-week：只看创建时间，窗口内命中（近 7 天新建，与「近 7 天读过」互补）", () => {
		const fresh = item({ ctime: NOW - 2 * DAY });
		const stale = item({ ctime: NOW - 30 * DAY });
		const noCtime = item({ ctime: 0 });
		const src = { kind: "usage", value: "created-week" } as const;
		expect(matchesSource(fresh, src, NOW)).toBe(true);
		expect(matchesSource(stale, src, NOW)).toBe(false);
		// 没有创建时间的（旧数据 / 拿不到 stat）不该混进来
		expect(matchesSource(noCtime, src, NOW)).toBe(false);
	});

	it("all：恒真", () => {
		expect(matchesSource(item(), { kind: "all" })).toBe(true);
	});

	it("folder：精确 vs 含子文件夹", () => {
		const a = item({ folder: "sub" });
		const b = item({ folder: "sub/deep" });
		expect(matchesSource(a, { kind: "folder", value: "sub" })).toBe(true);
		expect(matchesSource(b, { kind: "folder", value: "sub" })).toBe(false);
		expect(matchesSource(b, { kind: "folder", value: "sub", includeSubs: true })).toBe(true);
		// 避免前缀误伤：sub 不应匹配 subx
		expect(matchesSource(item({ folder: "subx" }), { kind: "folder", value: "sub", includeSubs: true })).toBe(false);
	});

	it("tag：精确 vs 含子标签（去 #）", () => {
		const a = item({ tags: ["读书/历史"] });
		expect(matchesSource(a, { kind: "tag", value: "#读书" })).toBe(false);
		expect(matchesSource(a, { kind: "tag", value: "读书", includeSubs: true })).toBe(true);
		expect(matchesSource(a, { kind: "tag", value: "读书/历史" })).toBe(true);
	});

	it("property：按名 / 按名=值", () => {
		const a = item({ props: { 类型: ["书", "文章"] } });
		expect(matchesSource(a, { kind: "property", value: "类型" })).toBe(true);
		expect(matchesSource(a, { kind: "property", value: "类型=书" })).toBe(true);
		expect(matchesSource(a, { kind: "property", value: "类型=影" })).toBe(false);
		expect(matchesSource(a, { kind: "property", value: "缺失" })).toBe(false);
	});

	it("usage：today / recent / frequent / idle", () => {
		const today = item({ usageCount: 1, usageLast: NOW, usageToday: 2 });
		const freq = item({ usageCount: USAGE_FREQ_MIN, usageLast: NOW - 2 * DAY });
		const idle = item({ usageCount: 3, usageLast: NOW - (USAGE_IDLE_DAYS + 1) * DAY });
		const never = item();
		expect(matchesSource(today, { kind: "usage", value: "today" }, NOW)).toBe(true);
		expect(matchesSource(freq, { kind: "usage", value: "today" }, NOW)).toBe(false);
		expect(matchesSource(freq, { kind: "usage", value: "frequent" }, NOW)).toBe(true);
		expect(matchesSource(freq, { kind: "usage", value: "recent" }, NOW)).toBe(true);
		expect(matchesSource(idle, { kind: "usage", value: "idle" }, NOW)).toBe(true);
		expect(matchesSource(never, { kind: "usage", value: "any" }, NOW)).toBe(false);
	});

	it("filterBySource：组合过滤", () => {
		const list = [item({ path: "x.md", folder: "a" }), item({ path: "y.md", folder: "b" })];
		expect(filterBySource(list, { kind: "folder", value: "a" }).map((i) => i.path)).toEqual(["x.md"]);
	});
});

describe("card-source 排序", () => {
	const list = [
		item({ path: "1.md", title: "乙", mtime: 100, ctime: 5, refs: 1, usageCount: 3 }),
		item({ path: "2.md", title: "甲", mtime: 300, ctime: 1, refs: 9, usageCount: 1 }),
		item({ path: "3.md", title: "丙", mtime: 200, ctime: 9, refs: 5, usageCount: 2 }),
	];

	it("mtime 默认降序（新→旧）", () => {
		expect(sortCards(list, "mtime").map((i) => i.path)).toEqual(["2.md", "3.md", "1.md"]);
	});
	it("ctime 升序", () => {
		expect(sortCards(list, "ctime", "asc").map((i) => i.path)).toEqual(["2.md", "1.md", "3.md"]);
	});
	it("refs 降序", () => {
		expect(sortCards(list, "refs").map((i) => i.path)).toEqual(["2.md", "3.md", "1.md"]);
	});
	it("usage 降序", () => {
		expect(sortCards(list, "usage").map((i) => i.path)).toEqual(["1.md", "3.md", "2.md"]);
	});
	it("name 升序（中文 collation）", () => {
		const sorted = sortCards(list, "name", "asc").map((i) => i.title);
		expect(sorted).toHaveLength(3);
		expect(sorted[0]).not.toBe(sorted[1]);
	});
	it("不改原数组", () => {
		const before = list.map((i) => i.path);
		sortCards(list, "mtime");
		expect(list.map((i) => i.path)).toEqual(before);
	});
});

describe("card-source 分组", () => {
	const list = [
		item({ path: "1.md", folder: "a", tags: ["t1"], read: true, incompletePct: 100, taskTotal: 2, taskOpen: 0 }),
		item({ path: "2.md", folder: "a", tags: ["t2"], read: false, incompletePct: 40, taskTotal: 0 }),
		item({ path: "3.md", folder: "", tags: [], read: false, incompletePct: -1, taskTotal: 1, taskOpen: 1 }),
	];

	it("none：单组", () => {
		expect(groupCards(list, "none")).toEqual([{ key: "", items: list }]);
	});
	it("folder：库根兜底", () => {
		const g = groupCards(list, "folder");
		expect(g.map((x) => x.key)).toEqual(["a", "库根"]);
	});
	it("tag：无标签兜底", () => {
		expect(groupCards(list, "tag").map((x) => x.key)).toEqual(["t1", "t2", "无标签"]);
	});
	it("read：已读/未读", () => {
		const g = groupCards(list, "read");
		expect(g.find((x) => x.key === "已读")!.items.map((i) => i.path)).toEqual(["1.md"]);
	});
	it("incomplete：已完成/未完成/不参与", () => {
		expect(groupCards(list, "incomplete").map((x) => x.key)).toEqual(["已完成", "未完成", "不参与"]);
	});
	it("task：全部完成/无任务/有未完成", () => {
		expect(groupCards(list, "task").map((x) => x.key)).toEqual(["全部完成", "无任务", "有未完成"]);
	});
	it("source：按调用方注入的来源分组，篇数多的组在前", () => {
		const g = groupCards(list, "source", (it) => (it.path === "1.md" ? "收件箱" : "未记录"));
		expect(g.map((x) => x.key)).toEqual(["未记录", "收件箱"]);
		expect(g[0].items.length).toBe(2);
	});
	it("source：不注入 sourceOf 时退回父文件夹一级", () => {
		const g = groupCards(list, "source");
		expect(g.map((x) => x.key)).toEqual(["a", "库根"]);
	});

	it("words：分档后按档位从小到大排（不按首次出现）", () => {
		const band = (p: string, words: number): CardItem => item({ path: p, words });
		const g = groupCards(
			[
				band("huge.md", 120000),
				band("small.md", 500),
				band("mid.md", 3000),
				band("w5.md", 50000),
			],
			"words",
		);
		expect(g.map((x) => x.key)).toEqual([
			"3 千字内",
			"3 千 – 1 万",
			"5 万 – 10 万",
			"10 万字以上",
		]);
	});

	it("words：边界值「下限含、上限不含」，3000 落 3 千–1 万", () => {
		expect(wordBandLabel(0)).toBe("3 千字内");
		expect(wordBandLabel(2999)).toBe("3 千字内");
		expect(wordBandLabel(3000)).toBe("3 千 – 1 万");
		expect(wordBandLabel(9999)).toBe("3 千 – 1 万");
		expect(wordBandLabel(10000)).toBe("1 万 – 2 万");
		expect(wordBandLabel(99999)).toBe("5 万 – 10 万");
		expect(wordBandLabel(100000)).toBe("10 万字以上");
	});

	it("ctime：近一月按天、更早合并、缺时间垫底", () => {
		const now = Date.now();
		const g = groupCards(
			[
				item({ path: "old.md", ctime: now - 60 * DAY }),
				item({ path: "none.md", ctime: 0 }),
				item({ path: "new.md", ctime: now - 60_000 }),
			],
			"ctime",
		);
		expect(g.map((x) => x.key)).toEqual([
			createdDayKey(now - 60_000, now),
			"更早（30 天前）",
			"未知",
		]);
	});

	it("createdDayKey：30 天是分界", () => {
		const now = Date.now();
		expect(createdDayKey(now - 31 * DAY, now)).toBe("更早（30 天前）");
		expect(createdDayKey(now - 29 * DAY, now)).not.toBe("更早（30 天前）");
	});
});
