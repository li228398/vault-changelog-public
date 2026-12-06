import {
    dayBounds, dateToStr, shiftDayStr, resolveRange, inRange, rangeLabel, parseLocaleTimestamp,
} from "../core/date-range";

describe("日期范围筛选（错误日志自定义日期复制）", () => {
    const d = (s: string): number => dayBounds(s)!.from;

    it("dayBounds 取本地日起止且非法日期返回 null", () => {
        const b = dayBounds("2026-12-01")!;
        expect(b.to - b.from).toBe(86_399_999);
        expect(dayBounds("bad")).toBeNull();
        expect(dateToStr(new Date(b.from))).toBe("2026-12-01");
    });

    it("shiftDayStr 跨月正确", () => {
        expect(shiftDayStr("2026-12-01", -1)).toBe("2026-11-30");
        expect(shiftDayStr("2026-01-01", -1)).toBe("2025-12-31");
    });

    it("预设 today / 7d / 30d 覆盖正确天数", () => {
        const today = dateToStr(new Date());
        const r7 = resolveRange("7d");
        expect(dateToStr(new Date(r7.from!))).toBe(shiftDayStr(today, -6));
        expect(dateToStr(new Date(r7.to!))).toBe(today);
        const r30 = resolveRange("30d");
        expect(dateToStr(new Date(r30.from!))).toBe(shiftDayStr(today, -29));
    });

    it("自定义只填一端：另一端不限制", () => {
        const r = resolveRange("custom", "2026-12-01", "");
        expect(inRange(d("2026-12-01"), r)).toBe(true);
        expect(inRange(d("2026-11-30"), r)).toBe(false);
        expect(inRange(d("2027-01-01"), r)).toBe(true);
        expect(rangeLabel(r)).toBe("2026-12-01 ~ 至今");
    });

    it("自定义起止含边界，越界被排除", () => {
        const r = resolveRange("custom", "2026-12-01", "2026-12-03");
        expect(inRange(dayBounds("2026-12-01")!.from, r)).toBe(true);
        expect(inRange(dayBounds("2026-12-03")!.to, r)).toBe(true);
        expect(inRange(dayBounds("2026-12-03")!.to + 1, r)).toBe(false);
        expect(inRange(dayBounds("2026-11-30")!.to, r)).toBe(false);
    });

    it("parseLocaleTimestamp 解析 zh-CN 时间文本", () => {
        const t = parseLocaleTimestamp("2026/12/1 22:51:28");
        expect(t).not.toBeNull();
        expect(dateToStr(new Date(t!))).toBe("2026-12-01");
        expect(parseLocaleTimestamp("")).toBeNull();
    });
});
