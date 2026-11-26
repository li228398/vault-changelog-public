// 日期纯函数：核心是「本地时区」语义，锁住 toISOString() 导致的差一天 bug。
import { DAY_MS, startOfDay, fmtDay } from "../core/day-util";

describe("day-util（本地时区日期）", () => {
	it("startOfDay 归到当天本地 00:00", () => {
		const s = startOfDay(new Date(2026, 6, 29, 15, 42, 10).getTime());
		const r = new Date(s);
		expect([r.getHours(), r.getMinutes(), r.getSeconds(), r.getMilliseconds()]).toEqual([
			0, 0, 0, 0,
		]);
		expect(fmtDay(s)).toBe("2026-07-29");
	});

	it("fmtDay 用本地时区而非 UTC（toISOString 在东八区会把本地 0 点退回前一天）", () => {
		const localMidnight = new Date(2026, 6, 29, 0, 0, 0);
		expect(fmtDay(localMidnight.getTime())).toBe("2026-07-29");
	});

	it("fmtDay 月日补零", () => {
		expect(fmtDay(new Date(2026, 0, 5, 12).getTime())).toBe("2026-01-05");
		expect(fmtDay(new Date(2026, 11, 31, 23).getTime())).toBe("2026-12-31");
	});

	it("startOfDay 幂等", () => {
		const once = startOfDay(new Date(2026, 6, 29, 23, 59).getTime());
		expect(startOfDay(once)).toBe(once);
	});

	it("DAY_MS 为一天", () => {
		expect(DAY_MS).toBe(86400000);
	});
});
