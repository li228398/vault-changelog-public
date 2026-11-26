import { buildYearMonthTree, monthKeyOf, UNKNOWN_TIME_KEY } from "../core/time-bucket";

describe("time-bucket（时间树年月分桶）", () => {
	describe("monthKeyOf：本地年月", () => {
		it("纯日期 / 纯日期+时间（无时区）按字面取，不受解析时区影响", () => {
			expect(monthKeyOf("2026-09-27")).toBe("2026-09");
			expect(monthKeyOf("2026-09-27 14:00")).toBe("2026-09");
			expect(monthKeyOf("2025-01-03")).toBe("2025-01");
		});

		it("带时区标识的时间戳真解析后换算成本地月", () => {
			// 取月中正午：-12 ~ +14 任何时区换算后都还在 6 月，避免跨时区断言不稳
			expect(monthKeyOf("2026-06-15T12:00:00Z")).toBe("2026-06");
			expect(monthKeyOf("2026-06-15T12:00:00+08:00")).toBe("2026-06");
		});

		it("毫秒时间戳可用", () => {
			expect(monthKeyOf(new Date("2026-06-15T12:00:00Z").getTime())).toBe("2026-06");
		});

		it("空值 / 不可解析 → null（由调用方归入未知时间，不猜）", () => {
			expect(monthKeyOf(null)).toBeNull();
			expect(monthKeyOf(undefined)).toBeNull();
			expect(monthKeyOf("")).toBeNull();
			expect(monthKeyOf("   ")).toBeNull();
			expect(monthKeyOf("不是日期")).toBeNull();
			expect(monthKeyOf(Number.NaN)).toBeNull();
		});
	});

	describe("buildYearMonthTree", () => {
		const entries = [
			{ path: "笔记/秋.md", createdAt: "2026-09-02" },
			{ path: "笔记/夏.md", createdAt: "2026-08-15" },
			{ path: "笔记/春.md", createdAt: "2026-09-21" },
			{ path: "归档/旧.md", createdAt: "2025-12-30" },
			{ path: "临时/无日期.md", createdAt: null },
		];

		it("年降序、年内月降序（新的在上）", () => {
			const tree = buildYearMonthTree(entries);
			expect(tree[0].year).toBe("2026");
			expect(tree[0].months.map((m) => m.key)).toEqual(["2026-09", "2026-08"]);
			expect(tree[1].year).toBe("2025");
			expect(tree[1].months.map((m) => m.key)).toEqual(["2025-12"]);
		});

		it("count = 子月之和", () => {
			const tree = buildYearMonthTree(entries);
			expect(tree[0].count).toBe(3);
			expect(tree[1].count).toBe(1);
		});

		it("未知时间恒排最后，且独立成一组", () => {
			const tree = buildYearMonthTree(entries);
			const last = tree[tree.length - 1];
			expect(last.year).toBe(UNKNOWN_TIME_KEY);
			expect(last.count).toBe(1);
			expect(last.months[0].paths).toEqual(["临时/无日期.md"]);
		});

		it("月份内按路径升序", () => {
			const tree = buildYearMonthTree(entries);
			expect(tree[0].months[0].paths).toEqual(["笔记/春.md", "笔记/秋.md"]);
		});

		it("未知分组标签可自定义", () => {
			const tree = buildYearMonthTree(entries, { unknownLabel: "未知时间" });
			expect(tree[tree.length - 1].year).toBe("未知时间");
		});

		it("desc:false 反转年与月，但未知时间仍在最后", () => {
			const tree = buildYearMonthTree(entries, { desc: false });
			expect(tree.map((n) => n.year)).toEqual(["2025", "2026", UNKNOWN_TIME_KEY]);
			expect(tree[1].months.map((m) => m.key)).toEqual(["2026-08", "2026-09"]);
		});

		it("空输入 → 空树（不是带未知项的树）", () => {
			expect(buildYearMonthTree([])).toEqual([]);
		});
	});
});
