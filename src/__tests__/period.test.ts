import {
	weekStartOf,
	weekEndOf,
	monthOfDay,
	normalizeRange,
	monthsBetween,
	periodSpan,
} from "../utils/period";

// 2026-07-31 是周五 → 所在周周一应为 2026-07-27
const FRI = "2026-07-31";

describe("period 统一周期抽象", () => {
	describe("weekStartOf / weekEndOf", () => {
		it("周五回到周一", () => {
			expect(weekStartOf(FRI)).toBe("2026-07-27");
		});
		it("周一自身不变", () => {
			expect(weekStartOf("2026-07-27")).toBe("2026-07-27");
		});
		it("周日(2026-08-02)回到当周周一 2026-07-27", () => {
			expect(weekStartOf("2026-08-02")).toBe("2026-07-27");
		});
		it("周末端 = 周一 +6 天", () => {
			expect(weekEndOf("2026-07-27")).toBe("2026-08-02");
		});
	});

	describe("monthOfDay / normalizeRange / monthsBetween", () => {
		it("取日所在自然月", () => {
			expect(monthOfDay(FRI)).toBe("2026-07");
		});
		it("normalizeRange 保证 from<=to", () => {
			const r = normalizeRange("2026-08-10", "2026-08-01");
			expect(r.from).toBe("2026-08-01");
			expect(r.to).toBe("2026-08-10");
		});
		it("monthsBetween 跨月去重升序", () => {
			expect(monthsBetween("2026-07-27", "2026-08-02").sort()).toEqual(["2026-07", "2026-08"]);
		});
		it("monthsBetween 单月不重复", () => {
			expect(monthsBetween("2026-07-01", "2026-07-31")).toEqual(["2026-07"]);
		});
	});

	describe("periodSpan", () => {
		it("month → 单桶、无边界", () => {
			const s = periodSpan({ kind: "month", key: "2026-07" });
			expect(s.months).toEqual(["2026-07"]);
			expect(s.from).toBeUndefined();
			expect(s.to).toBeUndefined();
		});
		it("week → 覆盖周一起止 + 跨月桶", () => {
			const s = periodSpan({ kind: "week", start: "2026-07-27" });
			expect(s.from).toBe("2026-07-27");
			expect(s.to).toBe("2026-08-02");
			expect(s.months.sort()).toEqual(["2026-07", "2026-08"]);
		});
		it("range → 日期区间 + 覆盖桶", () => {
			const s = periodSpan({ kind: "range", from: "2026-07-30", to: "2026-08-03" });
			expect(s.from).toBe("2026-07-30");
			expect(s.to).toBe("2026-08-03");
			expect(s.months.sort()).toEqual(["2026-07", "2026-08"]);
		});
	});
});
