import { UsageTracker, RETAIN_DAYS } from "../core/usage-tracker";

/** 最小假 app：只提供 vault.adapter.read/write。 */
function fakeApp() {
	const store: Record<string, string> = {};
	return {
		store,
		app: {
			vault: {
				adapter: {
					read: async (p: string) => {
						if (!(p in store)) throw new Error("ENOENT");
						return store[p];
					},
					write: async (p: string, data: string) => {
						store[p] = data;
					},
				},
			},
		} as any,
	};
}

const DAY = 86_400_000;

describe("usage-tracker 数据版本（供视图精准刷新，替代时间兜底）", () => {
	it("实质变更才自增：30s 去重分支不自增", () => {
		const { app } = fakeApp();
		const t = new UsageTracker(app);
		const now = new Date(2026, 9, 13, 10, 0, 0).getTime();
		const v0 = t.dataVersion;
		t.record("a.md", now); // 首次记录 → 实质变更
		expect(t.dataVersion).toBe(v0 + 1);
		const v1 = t.dataVersion;
		t.record("a.md", now + 5_000); // 30s 内重复 → 只推进 lastOpen，计数没变
		expect(t.dataVersion).toBe(v1);
		t.record("a.md", now + 40_000); // 超过去重窗口 → 又一次实质变更
		expect(t.dataVersion).toBe(v1 + 1);
	});

	it("remove / rename 也算变更", () => {
		const { app } = fakeApp();
		const t = new UsageTracker(app);
		t.record("a.md", Date.now());
		const v = t.dataVersion;
		t.rename("a.md", "b.md");
		expect(t.dataVersion).toBe(v + 1);
		t.remove("b.md");
		expect(t.dataVersion).toBe(v + 2);
	});
});

describe("usage-tracker 使用轨迹采集", () => {
	beforeEach(() => jest.useFakeTimers());
	afterEach(() => jest.useRealTimers());

	it("record：累计次数 / 最后打开 / 按日计数", () => {
		const { app } = fakeApp();
		const t = new UsageTracker(app);
		const now = new Date(2026, 9, 12, 10, 0, 0).getTime();
		t.record("a.md", now);
		expect(t.count("a.md")).toBe(1);
		expect(t.lastOpen("a.md")).toBe(now);
		expect(t.todayCount("a.md", now)).toBe(1);
		expect(t.get("a.md")!.days["2026-10-12"]).toBe(1);
	});

	it("30s 内同文件重复打开不计次数，但推进 lastOpen", () => {
		const { app } = fakeApp();
		const t = new UsageTracker(app);
		const now = Date.now();
		t.record("a.md", now);
		t.record("a.md", now + 5_000);
		expect(t.count("a.md")).toBe(1);
		expect(t.lastOpen("a.md")).toBe(now + 5_000);
		t.record("a.md", now + 40_000);
		expect(t.count("a.md")).toBe(2);
	});

	it("recentCount：只累计窗口内的天数", () => {
		const { app } = fakeApp();
		const t = new UsageTracker(app);
		const now = new Date(2026, 9, 12, 12, 0, 0).getTime();
		t.record("a.md", now);
		t.record("a.md", now - 3 * DAY);
		t.record("a.md", now - 40 * DAY);
		expect(t.recentCount("a.md", 7, now)).toBe(2);
		expect(t.recentCount("a.md", 60, now)).toBe(3);
	});

	it("ranking：按累计次数降序", () => {
		const { app } = fakeApp();
		const t = new UsageTracker(app);
		const now = Date.now();
		t.record("a.md", now);
		t.record("b.md", now);
		t.record("b.md", now + 60_000);
		expect(t.ranking().map((r) => r.path)).toEqual(["b.md", "a.md"]);
	});

	it("prune：按日明细只留 RETAIN_DAYS 天，总次数保留", () => {
		const { app } = fakeApp();
		const t = new UsageTracker(app);
		const now = new Date(2026, 9, 12, 12, 0, 0).getTime();
		t.record("a.md", now - (RETAIN_DAYS + 5) * DAY);
		t.record("a.md", now);
		t.prune(now);
		const e = t.get("a.md")!;
		expect(e.count).toBe(2);
		expect(Object.keys(e.days)).toEqual(["2026-10-12"]);
	});

	it("remove / rename 同步", () => {
		const { app } = fakeApp();
		const t = new UsageTracker(app);
		const now = Date.now();
		t.record("a.md", now);
		t.rename("a.md", "b.md");
		expect(t.count("a.md")).toBe(0);
		expect(t.count("b.md")).toBe(1);
		t.remove("b.md");
		expect(t.count("b.md")).toBe(0);
	});

	it("关闭后不再记录", () => {
		const { app } = fakeApp();
		const t = new UsageTracker(app);
		t.setEnabled(false);
		t.record("a.md", Date.now());
		expect(t.count("a.md")).toBe(0);
	});

	it("flush → load 往返一致", async () => {
		const { app, store } = fakeApp();
		const t = new UsageTracker(app);
		const now = new Date(2026, 9, 12, 9, 0, 0).getTime();
		t.record("a.md", now);
		t.record("sub/b.md", now);
		await t.flush();
		expect(Object.keys(store)).toContain(".repo-dashboard/usage.json");

		const t2 = new UsageTracker(app);
		await t2.load();
		expect(t2.count("a.md")).toBe(1);
		expect(t2.count("sub/b.md")).toBe(1);
		expect(t2.lastOpen("a.md")).toBe(now);
	});
});
