// 单篇笔记的「批注」统计（阅读详情用）。
//
// 口径（用户 2026-12-02 给定）：**划线 ×1 + 高亮块 ×3**。
//   · 划线 = 本插件的文档级标记 `<u>…</u>`（core/underline.ts，已跳过代码块/行内代码/数学块）；
//   · 高亮块 = 高亮块插件写进正文的 callout 块，每块末尾有一个行级锚点 `^hl-xxxx`。
//     只认「整行只有锚点」的形态：行内的 `[[笔记#^hl-x]]` 是**引用**，不是本文件的块。
// 不数的东西（避免虚高）：普通 `==高亮==`、`**加粗**`、评论、以及被引用的高亮块。
// 纯函数、不读盘、可单测。

import { extractUnderlines } from "./underline";

/** 划线的权重（用户口径：一条算 1） */
export const UNDERLINE_WEIGHT = 1;
/** 高亮块权重（用户口径：一块算 3） */
export const HIGHLIGHT_WEIGHT = 3;
/** 密度条满格对应的权重合计（12 格；超过就顶格显示实际值） */
export const DENSITY_FULL_WEIGHT = 12;

export interface NoteAnnotationStats {
	/** <u>…</u> 划线条数 */
	underlines: number;
	/** 高亮块个数（行级 `^hl-` 锚点） */
	highlights: number;
	/** 批注权重合计 = 划线×1 + 高亮块×3 */
	weight: number;
	/** 每千字权重（保留两位小数；字数 ≤0 时为 0） */
	perKilo: number;
}

/** 去掉围栏代码块与行内代码：里面的 `^hl-xxx` 是示例，不是真块（与划线口径保持一致）。 */
function stripCode(content: string): string {
	return content
		.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, "")
		.replace(/`[^`\n]*`/g, "");
}

/** 统计一段正文的批注量。`words` 只用于算每千字密度，传 0 则 perKilo=0。 */
export function countAnnotation(content: string, words = 0): NoteAnnotationStats {
	const underlines = extractUnderlines(content).length;
	// 每次新建正则：带 g 的正则在模块级复用会残留 lastIndex（跨调用会漏计数）。
	// 允许锚点后面跟内联 meta（`^hl-x [title:: …]`），所以只要求行首是 ^hl-。
	const re = /^[ \t]*\^hl-[a-z0-9-]+/gim;
	const highlights = (stripCode(content).match(re) ?? []).length;
	const weight = underlines * UNDERLINE_WEIGHT + highlights * HIGHLIGHT_WEIGHT;
	const safeWords = Number.isFinite(words) && words > 0 ? words : 0;
	const perKilo = safeWords > 0 ? Math.round((weight / safeWords) * 1000 * 100) / 100 : 0;
	return { underlines, highlights, weight, perKilo };
}

/** 密度条填充比例（0–1）：权重达到 DENSITY_FULL_WEIGHT 即满格。 */
export function densityRatio(weight: number): number {
	if (!Number.isFinite(weight) || weight <= 0) return 0;
	return Math.min(1, weight / DENSITY_FULL_WEIGHT);
}
