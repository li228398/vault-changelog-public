import {
	MIN_POINTS_FOR_FORECAST,
	FORECAST_DAYS,
	addDays,
	normalizePoints,
	buildProgressTrend,
	makeTodayPoint,
} from "../core/hub-progress-trend";

const pt = (day: string, ratio: number, readTotal = 10, total = 100) => ({ day, ratio, readTotal, total });

describe("整理进度趋势 · 纯函数", () => {
	it("同日覆盖 + 按日升序 + ratio 夹在 0–100", () => {
		const raw = [
			pt("2026-11-28", 20),
			pt("2026-11-26", 10),
			pt("2026-11-28", 25), // 同日后来覆盖
			{ day: "bad", ratio: 5 },
			pt("2026-11-27", 999),
		];
		const out = normalizePoints(raw);
		expect(out.map((p) => p.day)).toEqual(["2026-11-26", "2026-11-27", "2026-11-28"]);
		expect(out[1].ratio).toBe(100);
		expect(out[2].ratio).toBe(25);
	});

	it("样本不足 3 天不预测、不画未来、明说在攒数据", () => {
		const t = buildProgressTrend([pt("2026-11-28", 10), pt("2026-11-29", 14)], "2026-11-30");
		expect(t.insufficient).toBe(true);
		expect(t.forecast).toHaveLength(0);
		expect(t.dailyDelta).toBeNull();
		expect(t.premise).toContain("攒够");
	});

	it("满 3 天：未来是条件外推，区间带上下沿有序，前提写明是估计不是承诺", () => {
		const t = buildProgressTrend([
			pt("2026-11-26", 10),
			pt("2026-11-27", 14),
			pt("2026-11-28", 18),
		], "2026-11-28");
		expect(t.insufficient).toBe(false);
		expect(t.forecast).toHaveLength(FORECAST_DAYS);
		expect(t.dailyDelta).toBe(4);
		for (const f of t.forecast) {
			expect(f.low).toBeLessThanOrEqual(f.center);
			expect(f.center).toBeLessThanOrEqual(f.high);
			expect(f.ratio === undefined).toBe(true); // 预测点没有 ratio 字段，避免被当事实
		}
		expect(t.premise).toContain("若维持");
		expect(t.premise).toContain("不是承诺");
		expect(t.forecast[0].day).toBe(addDays("2026-11-28", 1));
	});

	it("进度回落时不外推上升（日均 ≤0 只给持平），不画漂亮上升曲线", () => {
		const t = buildProgressTrend([
			pt("2026-11-26", 40),
			pt("2026-11-27", 30),
			pt("2026-11-28", 20),
		], "2026-11-28");
		expect(t.insufficient).toBe(false);
		expect(t.forecast.every((f) => f.center === 20 && f.low === 20 && f.high === 20)).toBe(true);
	});

	it("满载 100% 不外推超过 100", () => {
		const t = buildProgressTrend([
			pt("2026-11-26", 96),
			pt("2026-11-27", 99),
			pt("2026-11-28", 100),
		], "2026-11-28");
		expect(t.forecast.every((f) => f.high <= 100 && f.center <= 100)).toBe(true);
	});

	it("日间距按真实天数摊薄（隔 2 天的增量不当成 1 天）", () => {
		const t = buildProgressTrend([
			pt("2026-11-26", 10),
			pt("2026-11-28", 14), // 2 天涨 4 → 日均 2
			pt("2026-11-30", 18), // 2 天涨 4 → 日均 2
		], "2026-11-30");
		expect(t.dailyDelta).toBe(2);
	});

	it("makeTodayPoint 夹取 0–100 并取整", () => {
		expect(makeTodayPoint(12.6, 12, 100, "2026-11-30")).toEqual({
			day: "2026-11-30", ratio: 13, readTotal: 12, total: 100,
		});
		expect(makeTodayPoint(-5, 0, 0, "2026-11-30").ratio).toBe(0);
	});

	it("addDays 跨月跨年正确", () => {
		expect(addDays("2026-11-30", 1)).toBe("2026-12-01");
		expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
		expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
	});
});
