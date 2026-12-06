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
/**
 * 把 frontmatter 里各种写法的日期归一化为 `YYYY-MM-DD`（2026-11-28 UI 审查 BUG-08）。
 *
 * 阅读画像的连续天数用 `dates.start` / `dates.done` 与 `dateKey()` 生成的键做 Set 匹配。
 * 原代码直接 `slice(0,10)`：ISO 时间戳能匹配，但 `2026/11/28` 或带时区偏移的写法
 * 会静默对不上 → 连续天数恒为 0，且没有任何报错。这里统一走本地日期键。
 *
 * 支持：YYYY-MM-DD / YYYY/MM/DD / ISO 时间戳（含 Z 与时区偏移）。
 * 无法解析时返回空串（调用方过滤掉），不抛错。
 */
export function normalizeDateKey(raw: unknown): string {
	// 只接受字符串与 Date：数字（如年份 2026）会被 new Date(n) 当成毫秒偏移，
	// 静默产出 1970 年的错误日期，比空串更危险。
	if (typeof raw !== "string" && !(raw instanceof Date)) return "";
	if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? "" : dateKey(raw);
	const s = String(raw).trim();
	if (!s) return "";
	// 纯日期：斜杠换连字符后直接校验，避开 Date 解析的时区/浏览器差异
	const m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/);
	if (m) {
		const key = `${m[1]}-${pad2(Number(m[2]))}-${pad2(Number(m[3]))}`;
		const d = new Date(`${key}T00:00:00`);
		if (!Number.isNaN(d.getTime()) && dateKey(d) === key) return key;
		return "";
	}
	const d = new Date(s);
	return Number.isNaN(d.getTime()) ? "" : dateKey(d);
}

export function captureDateFor(mtime: number, now = Date.now()): string {
	const today = dateKey(new Date(now));
	if (!Number.isFinite(mtime) || mtime <= 0) return today;
	const d = dateKey(new Date(mtime));
	if (d >= today) return today;
	return d;
}
