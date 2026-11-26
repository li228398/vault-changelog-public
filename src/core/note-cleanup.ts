// 「该清理的笔记」判定（纯函数）：供未完成笔记视图顶部的两个专题分区复用。
//
// 口径（2026-11-01 用户拍板）：
//   - 待废弃：frontmatter 的**任意**属性，只要**键名或值**里出现
//     「待废弃 / 废弃 / 待删 / 待删除 / deprecated / obsolete」就算 —— 不要求固定属性名，
//     `状态: 待废弃`、`待废弃: true`、`alias: 废弃草稿` 都能识别。
//   - 空文件：0 字节，或正文字数为 0（与仪表盘「空文件（0字节或无正文）」同口径）。
//
// 两条反直觉的坑，已写进判据里：
//   ① `废弃: false` 这种**显式否认**不该被列出来 —— 键名命中时还要看值是否为「是」。
//   ② `不废弃: true` / `not deprecated` 也不该算 —— 文本命中后要排除否定写法。

/** 视为「待废弃」的关键词（小写比较，含英文）。 */
const DEPRECATED_WORDS = ["待废弃", "废弃", "待删", "待删除", "deprecated", "obsolete"];

/** 否定写法：出现其一就不算待废弃。 */
const NEGATIONS = ["不废弃", "非废弃", "别废弃", "不用废弃", "not deprecated", "no deprecated"];

/** 文本里是否出现「待废弃」类关键词（且不是否定写法）。 */
function textHits(s: string): boolean {
	const low = String(s ?? "").toLowerCase();
	if (!DEPRECATED_WORDS.some((w) => low.includes(w))) return false;
	return !NEGATIONS.some((n) => low.includes(n));
}

/**
 * 值在语义上是否为「是」。
 * 键名命中（如 `待废弃: false`）时还要看值：明确写否就不算，否则「显式标记不废弃」会被误列。
 */
function isAffirmative(v: unknown): boolean {
	if (v === true) return true;
	if (v === false || v == null) return false;
	if (typeof v === "number") return v !== 0;
	if (typeof v === "string") {
		const s = v.trim().toLowerCase();
		if (!s) return false;
		return !["false", "no", "off", "n", "否", "0"].includes(s);
	}
	if (Array.isArray(v)) return v.length > 0;
	return false;
}

/** 一个属性的值是否表明「待废弃」。keyHit = 该属性的**键名**已命中关键词。 */
function valueSaysDeprecated(v: unknown, keyHit: boolean): boolean {
	if (Array.isArray(v)) return v.some((x) => valueSaysDeprecated(x, keyHit));
	if (v && typeof v === "object") {
		// 嵌套对象（如 `清理: { 状态: 待废弃 }`）：键名也参与判定
		return Object.entries(v as Record<string, unknown>).some(([k, x]) =>
			valueSaysDeprecated(x, keyHit || textHits(k)),
		);
	}
	if (keyHit) return isAffirmative(v);
	return typeof v === "string" ? textHits(v) : false;
}

/**
 * frontmatter 是否标记了「待废弃」。
 * 传 `metadataCache.getFileCache(file)?.frontmatter`；没有 frontmatter 传 null。
 */
export function isDeprecatedFrontmatter(
	fm: Record<string, unknown> | null | undefined,
): boolean {
	if (!fm || typeof fm !== "object") return false;
	for (const [k, v] of Object.entries(fm)) {
		if (valueSaysDeprecated(v, textHits(k))) return true;
	}
	return false;
}

/**
 * 空文件：0 字节，或正文字数为 0。
 * `size` 允许 undefined（移动端某些文件 stat 不全）—— 此时只看字数。
 */
export function isEmptyNote(size: number | undefined, words: number): boolean {
	if (typeof size === "number" && size === 0) return true;
	return !(words > 0);
}
