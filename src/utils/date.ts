// 统一的日期格式化工具，消除各视图 / 主程序中重复出现
// 的 getFullYear()+getMonth()+padStart 拼装逻辑。

/** 两位补零。 */
export function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

/** Date → YYYY-MM-DD（本地时区）。 */
export function dateKey(d: Date): string {
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** Date → YYYY-MM（自然月键，用于按月聚合 / 比较）。 */
export function monthKey(d: Date): string {
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

/** 当日日期串 YYYY-MM-DD。 */
export function todayISO(): string {
	return dateKey(new Date());
}

/**
 * 收纳条目该记哪一天（2026-10-22）。
 *
 * 原来一律记「我发现变化的那天」，于是：关着 Obsidian 写了三天、或跨设备同步后才打开，
 * 所有改动会**全堆到打开那天**——日期分布整个失真（这正是"按增量分日期"看起来不准的主因之一）。
 *
 * 现在优先用文件的**最后修改时间**（`stat.mtime`，跨设备拷贝/同步通常保留真实值）：
 *  - mtime 落在今天之前 → 记到 mtime 那天（补录到真实日期）；
 *  - mtime 是今天 / 未来 / 非法（时钟漂移）→ 记今天。
 *
 * 安全边界：mtime 不可信时（某些同步工具刷成"现在"）结果退化为今天，不比现状更差。
 */
export function captureDateFor(mtime: number, now = Date.now()): string {
	const today = dateKey(new Date(now));
	if (!Number.isFinite(mtime) || mtime <= 0) return today;
	const d = dateKey(new Date(mtime));
	if (d >= today) return today;
	return d;
}
