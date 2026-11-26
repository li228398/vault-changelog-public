/**
 * 字数口径的**唯一实现**（三插件共享件 · 2026-11-17 从大纲原样搬入）
 *
 * 为什么单独成文件：
 * 1. 三插件（超级大纲 / 高亮块 / 更好的仓库）都要显示字数，口径必须一致 ——
 *    `三插件方案-跨插件一致性约定.md` §二 规定「大纲先出，另两个后接」。
 * 2. 三个插件是三个独立仓库、各自独立构建，没有共享包；落地方式是
 *    **把本文件原样复制**到另两个插件（复制时只改文件头来源注释，算法一字不动）。
 * 3. 因此本文件**不得 import 任何东西**（obsidian / 本地模块都不行），复制过去就能用。
 *
 * ⚠️ 改口径的代价是三处同改。若确需修改，必须同时改：
 *    - `obsidian 大纲/大纲重复检测/src/word-count-core.ts`（来源）
 *    - `腾讯开发高亮块插件/高亮块插件仓库/src/utils/wordCountCore.ts`
 *    - `腾讯开发新仓库变动插件/新仓库变动插件/src/utils/word-count-core.ts`（本文件）
 *
 * 本插件接入点（2026-11-17，2.0 批 2 收尾）：
 *   - `backends/diff.ts` 的 `countWords()`：算「净字数」，看板/日报/月报上的数字全走它；
 *   - `duplicate-detect.ts` 的私有 `countWords()`：重复片段的「浪费字数」与长度分桶。
 * 两者原本各写一套正则（CJK 范围、假名韩文、空白切词），现在只留下本文件一份。
 *
 * 口径定义（源自「大纲字数」视图，原样搬出，未改任何规则）：
 *   - 中文：`[\u4e00-\u9fa5]` 的字符数（不含标点、数字、字母）
 *   - 英文：`\b\w+\b` 的匹配数（单词数，含数字串）
 *   - 混合：中文字符数 + 英文单词数（用于「篇幅量级」，避免全英文笔记显示 0 字）
 */

/** 中文字符数 */
export function countChineseChars(text: string): number {
	const matches = text.match(/[\u4e00-\u9fa5]/g);
	return matches ? matches.length : 0;
}

/** 英文单词数 */
export function countEnglishWords(text: string): number {
	const matches = text.match(/\b\w+\b/g);
	return matches ? matches.length : 0;
}

/**
 * 按口径取字数。`mode` 只有两档，与大纲设置项 `wordCountMode` 一致。
 */
export function countWords(text: string, mode: "chinese" | "english"): number {
	return mode === "english" ? countEnglishWords(text) : countChineseChars(text);
}

/**
 * 估算一段正文的「篇幅」：中文字符数 + 英文单词数。
 *
 * 为什么不直接用 countWords：中英混排时只算一种会严重低估（一篇几乎全英文的笔记
 * 在「中文」口径下会显示 0 字，用户会以为插件坏了）。
 */
export function countTextWords(text: string): number {
	return countChineseChars(text) + countEnglishWords(text);
}

/**
 * 字数的人类可读格式：过万换算成「万字」。
 *
 * 三插件允许格式差异（`1.2k` / `1234` / `18.3 万字`），但只要用本函数就天然一致。
 * 100 万以上不再保留小数（避免"1234.5 万字"这种比原文还长的写法）。
 */
export function formatWordCount(n: number): string {
	if (!Number.isFinite(n) || n <= 0) return "";
	if (n < 10000) return `${n} 字`;
	const w = n / 10000;
	return `${w >= 100 ? Math.round(w) : w.toFixed(1)} 万字`;
}
