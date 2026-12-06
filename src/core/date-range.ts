/**
 * 错误日志「自定义日期范围」纯逻辑（无 Obsidian / DOM 依赖，便于单测）。
 *
 * ⚠ 三插件同款文件，改动请同步三处：
 *   高亮块 src/services/date-range.ts
 *   超级大纲 src/date-range.ts
 *   更好的仓库 src/core/date-range.ts
 *
 * 日期一律按**本地日历日**解释（日志展示用的也是 toLocaleString 本地时间）：
 * from = 当天 00:00:00.000，to = 当天 23:59:59.999，均为 epoch ms。
 */
export interface DateRange {
    /** 含下界；null = 不限制起点 */
    from: number | null;
    /** 含上界；null = 不限制终点 */
    to: number | null;
}

export type DateRangePreset = "all" | "today" | "7d" | "30d" | "custom";

export const EMPTY_RANGE: DateRange = { from: null, to: null };

export const RANGE_PRESETS: Array<{ key: DateRangePreset; label: string }> = [
    { key: "all", label: "全部" },
    { key: "today", label: "今天" },
    { key: "7d", label: "近7天" },
    { key: "30d", label: "近30天" },
];

const pad = (n: number): string => ("0" + n).slice(-2);

/** YYYY-MM-DD → 本地日 00:00 / 23:59:59.999；非法日期返回 null */
export function dayBounds(dateStr: string): { from: number; to: number } | null {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || "");
    if (!m) return null;
    const from = new Date(+m[1], +m[2] - 1, +m[3], 0, 0, 0, 0).getTime();
    const to = new Date(+m[1], +m[2] - 1, +m[3], 23, 59, 59, 999).getTime();
    return Number.isNaN(from) || Number.isNaN(to) ? null : { from, to };
}

/** Date → 本地 YYYY-MM-DD */
export function dateToStr(d: Date): string {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function todayStr(): string {
    return dateToStr(new Date());
}

/** 在 YYYY-MM-DD 上加减天数（本地日，避开夏令时导致的 24h 误差） */
export function shiftDayStr(base: string, deltaDays: number): string {
    const b = dayBounds(base);
    if (!b) return base;
    const d = new Date(b.from);
    d.setDate(d.getDate() + deltaDays);
    return dateToStr(d);
}

/** preset（+ 自定义起止）→ 实际过滤范围 */
export function resolveRange(
    preset: DateRangePreset,
    fromStr = "",
    toStr = "",
): DateRange {
    const today = todayStr();
    switch (preset) {
        case "today": {
            const b = dayBounds(today);
            return b ? { from: b.from, to: b.to } : EMPTY_RANGE;
        }
        case "7d":
        case "30d": {
            const a = dayBounds(shiftDayStr(today, preset === "7d" ? -6 : -29));
            const b = dayBounds(today);
            return a && b ? { from: a.from, to: b.to } : EMPTY_RANGE;
        }
        case "custom": {
            const a = fromStr ? dayBounds(fromStr) : null;
            const b = toStr ? dayBounds(toStr) : null;
            if (!a && !b) return EMPTY_RANGE;
            return { from: a ? a.from : null, to: b ? b.to : null };
        }
        case "all":
        default:
            return EMPTY_RANGE;
    }
}

/** ts（epoch ms）是否落在范围内 */
export function inRange(ts: number, r: DateRange): boolean {
    if (typeof ts !== "number" || Number.isNaN(ts)) return false;
    if (r.from != null && ts < r.from) return false;
    if (r.to != null && ts > r.to) return false;
    return true;
}

/** 给复制回执用的一行范围说明 */
export function rangeLabel(r: DateRange): string {
    if (r.from == null && r.to == null) return "全部日期";
    const f = r.from != null ? dateToStr(new Date(r.from)) : "最早";
    const t = r.to != null ? dateToStr(new Date(r.to)) : "至今";
    return f === t ? f : `${f} ~ ${t}`;
}

/** 解析 toLocaleString('zh-CN', { hour12:false }) 之类文本；无数值 ts 的旧日志兜底用 */
export function parseLocaleTimestamp(text: string): number | null {
    const m = /(\d{4})[/.-](\d{1,2})[/.-](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(text || "");
    if (!m) return null;
    const t = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || "0")).getTime();
    return Number.isNaN(t) ? null : t;
}
