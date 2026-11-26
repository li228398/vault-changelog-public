// 日期工具：与 CodeMirror / Obsidian 无关的纯函数，便于单测。
// 时区是本模块的核心：所有「某一天」都用本地时区表达，
// 绝不用 toISOString()（它是 UTC，东八区下会把本地 0 点显示成前一天）。

/** 一天的毫秒数。 */
export const DAY_MS = 86400000;

/** 取某时刻所在自然日的本地 00:00。滑块按天步进，min/max 不对齐日界会让边界日期差一天。 */
export function startOfDay(ms: number): number {
	const d = new Date(ms);
	d.setHours(0, 0, 0, 0);
	return d.getTime();
}

/** 按本地时区格式化为 YYYY-MM-DD。 */
export function fmtDay(ms: number): string {
	const d = new Date(ms);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
