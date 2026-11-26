// 数值展示格式化纯函数：统一各视图的「字数」压缩口径，
// 避免同一个数字在书卡、读书日历等不同视图出现不同写法（口径不一致）。

/**
 * 字数紧凑格式：三位数以内精确展示，超过折算为 k / M。
 * 规则（用户 2026-09-23 指定）：6367 → "6.36k"，1200 → "1.2k"，850 → "850"，1234567 → "1.23M"。
 *
 * 刻意用**截断**而非四舍五入：字数只是体量参考，少报一点比多报一点更不容易被误读成精确值
 * （用户原话「不必十分精确」，并明确把 6367 写成 6.36k）。小数点后两位中的尾零会去掉，
 * 所以 1200 显示 "1.2k" 而不是 "1.20k"。
 */
export function formatWordCount(n: number): string {
	if (!Number.isFinite(n) || n <= 0) return "0";
	// 三位数以内精确
	if (n < 1000) return String(Math.round(n));
	const trimZero = (v: number) => v.toFixed(2).replace(/\.?0+$/, "");
	if (n >= 1_000_000) return trimZero(Math.floor(n / 10_000) / 100) + "M";
	return trimZero(Math.floor(n / 10) / 100) + "k";
}
