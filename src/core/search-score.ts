/**
 * 高级搜索 · 文档级相关度打分（2026-10-31）——纯函数，不依赖 obsidian，可直接单测。
 *
 * 背景（用户诉求"简单的相关性搜索"）：
 *   菜单里的「↕ 排序：相关性」此前是**空转**的 —— `applySort()` 里 `"rel"` 直接 return，
 *   等于不排序，真实顺序是"扫描先后 + 标题命中"，全库没有任何相关度。
 *   命中次数其实早就算出来了（`hitCounts`），但只拿去显示分组头计数，没用于排序。
 *
 * 为什么是"简单"的（不引入 TF-IDF / BM25）：
 *   全库动态语料要落盘维护词频与文档频率，成本远大于收益，而且本插件走的是"不建索引"路线
 *   （见 `__tests__/search-scan-bench.test.ts`：扫描 ≈1GB/s，瓶颈在读盘而非算分）。
 *   所以只用两个扫描期就有的信号：命中次数 + 标题命中。
 *
 * 口径：
 *   score = log1p(命中次数) + 标题命中加权
 *   命中次数用**对数**：一篇里同一个词出现 50 次，不该比出现 5 次的重要 10 倍
 *   —— 否则长文 / 反复提及同一个词的文件会单纯靠"篇幅"刷到最前面。
 */

/** 标题命中的加权（命中词出现在文件标题/文件名里 = 直接的主题信号）。 */
export const TITLE_HIT_BONUS = 0.7;

/**
 * 文档相关度。数值只在同数量级内比较（不是 0~1 归一），
 * 因为它只用在「反馈权重相同」时的 tie-break 上，不需要与 ±1e6~5e6 的反馈权重同尺度。
 *
 * @param hits 关键词在全文出现的总次数（`countHits` / 扫描期统计）
 * @param titleHit 标题或文件名是否命中
 */
export function scoreDoc(hits: number, titleHit: boolean): number {
	const h = Number.isFinite(hits) && hits > 0 ? hits : 0;
	return Math.log1p(h) + (titleHit ? TITLE_HIT_BONUS : 0);
}
