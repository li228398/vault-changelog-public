import {
	mergeSession,
	addPartialSecs,
	sumTables,
	fmtDuration,
	guardDayTable,
	type DayReadingTable,
} from "../core/reading-session";

describe("阅读会话 · 聚合纯函数", () => {
	it("mergeSession：首次建立 = 1 次会话，累计秒数；重复累加且会话 +1", () => {
		let t: DayReadingTable = {};
		t = mergeSession(t, "a.md", 30, 1000);
		expect(t["a.md"]).toEqual({ secs: 30, sessions: 1, lastTs: 1000 });
		t = mergeSession(t, "a.md", 20, 2000);
		expect(t["a.md"]).toEqual({ secs: 50, sessions: 2, lastTs: 2000 });
	});

	it("mergeSession：secs<=0 不产生记录", () => {
		const t = mergeSession({}, "a.md", 0, 1000);
		expect(t["a.md"]).toBeUndefined();
	});

	it("addPartialSecs：心跳只加秒数、不 +1 会话", () => {
		let t: DayReadingTable = {};
		t = addPartialSecs(t, "a.md", 20, 1000);
		expect(t["a.md"]).toEqual({ secs: 20, sessions: 0, lastTs: 1000 });
		// 结算时补剩余 5 秒并 +1 会话 → 总 25 秒、1 次
		t = mergeSession(t, "a.md", 5, 2000);
		expect(t["a.md"]).toEqual({ secs: 25, sessions: 1, lastTs: 2000 });
	});

	it("sumTables：跨天合并（秒数与次数求和、lastTs 取最大）", () => {
		const d1: DayReadingTable = { "a.md": { secs: 10, sessions: 1, lastTs: 100 } };
		const d2: DayReadingTable = { "a.md": { secs: 30, sessions: 2, lastTs: 500 } };
		const out = sumTables([d1, d2]);
		expect(out["a.md"]).toEqual({ secs: 40, sessions: 3, lastTs: 500 });
	});

	it("sumTables：多篇互不干扰", () => {
		const out = sumTables([{ "a.md": { secs: 10, sessions: 1, lastTs: 1 } }, { "b.md": { secs: 5, sessions: 1, lastTs: 2 } }]);
		expect(Object.keys(out).sort()).toEqual(["a.md", "b.md"]);
	});
});

describe("阅读会话 · fmtDuration", () => {
	it("秒 / 分 / 小时 三档", () => {
		expect(fmtDuration(0)).toBe("0 秒");
		expect(fmtDuration(45)).toBe("45 秒");
		expect(fmtDuration(60)).toBe("1 分");
		expect(fmtDuration(59 * 60)).toBe("59 分");
		expect(fmtDuration(60 * 60)).toBe("1 小时");
		expect(fmtDuration(72 * 60)).toBe("1 小时 12 分");
	});
});

describe("阅读会话 · guardDayTable 坏档过滤", () => {
	it("剔除非法条目，保留合法条目", () => {
		const raw = {
			"ok.md": { secs: 30, sessions: 2, lastTs: 1000 },
			"bad1.md": { secs: -5, sessions: 2, lastTs: 1000 },
			"bad2.md": { secs: 10, sessions: 1 }, // 缺 lastTs → lastTs=0 但保留
			"bad3.md": null,
			"bad4.md": "x",
		};
		const t = guardDayTable(raw);
		expect(t["ok.md"]).toEqual({ secs: 30, sessions: 2, lastTs: 1000 });
		expect(t["bad1.md"]).toBeUndefined();
		expect(t["bad2.md"]).toEqual({ secs: 10, sessions: 1, lastTs: 0 });
		expect(t["bad3.md"]).toBeUndefined();
		expect(t["bad4.md"]).toBeUndefined();
	});

	it("非对象输入返回空表", () => {
		expect(guardDayTable(null)).toEqual({});
		expect(guardDayTable("x")).toEqual({});
		expect(guardDayTable([])).toEqual({});
	});
});
