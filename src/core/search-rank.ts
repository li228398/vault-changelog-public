/**
 * 搜索 · BM25 文档相关度（2026-11-18）
 *
 * 背景（用户诉求「搜索结果按相关度排序，先看匹配度最高的几篇」）：
 *   旧实现 `core/search-score.ts` 的 `scoreDoc = log1p(总命中数) + 0.7*标题命中`，
 *   而且**正常正文搜索从不写 hitCounts**（只有标题/短语分支写）→ 分数恒为 0，
 *   排序实际只靠"标题命中与否"。用户搜一两个关键词得到几十篇、还得自己逐篇看。
 *
 * 为什么现在可以上 BM25（推翻旧注释里"不引入 TF-IDF/BM25"的结论）：
 *   旧理由「要落盘维护词频与文档频率、成本大」。但本插件**本来就逐篇读全文**
 *   （`search-scan.ts`：83MB 库全扫约 0.11s，瓶颈在读盘不在算分）。语料统计
 *   （df / N / avgdl）在一次扫描循环里顺手累加即可，**不需要额外建索引、不需要二次读盘**。
 *
 * 口径（Okapi BM25）：score = Σ_词 idf(词) * tf*(k1+1) / (tf + k1*(1 - b + b*dl/avgdl))
 *   · tf  = 该词在这篇出现次数（词频）
 *   · idf = ln(1 + (N - df + 0.5)/(df + 0.5))（词稀有度：只在少数笔记出现的词更值钱）
 *   · dl/avgdl = 文档长度归一化（长文不因篇幅大而虚高）
 *   · titleHit 额外加常量权重（命中标题/文件名是强主题信号）
 * 纯函数、零 obsidian 依赖，可直接单测。
 */

import { TITLE_HIT_BONUS } from "./search-score";

/** 语料统计（一次全库扫描期间累计）。 */
export interface RankCorpus {
	/** 参与统计的文档数。 */
	N: number;
	/** 所有文档长度（字符数）之和，用于 avgdl。 */
	totalLen: number;
	/** 词 → 包含该词的文档数（document frequency）。 */
	df: Map<string, number>;
}

export function createRankCorpus(): RankCorpus {
	return { N: 0, totalLen: 0, df: new Map() };
}

/** BM25 参数：k1 控制词频饱和，b 控制长度归一化强度（业界常用默认值）。 */
export const BM25_K1 = 1.2;
export const BM25_B = 0.75;

/** 子串出现次数（非重叠，大小写需调用方先归一）。 */
export function countOccurrences(haystack: string, needle: string): number {
	if (!needle || !haystack) return 0;
	let count = 0;
	let from = 0;
	for (;;) {
		const i = haystack.indexOf(needle, from);
		if (i < 0) break;
		count++;
		from = i + needle.length;
	}
	return count;
}

/**
 * 观测一篇文档：返回该文档的 per-term 词频（tf），并把 df / N / totalLen 累加进语料。
 * @param lowerContent 已转小写的正文
 * @param lowerTerms   已转小写、去重后的查询词
 */
export function observeDoc(corpus: RankCorpus, lowerContent: string, lowerTerms: string[]): Map<string, number> {
	const tf = new Map<string, number>();
	for (const t of lowerTerms) {
		const c = countOccurrences(lowerContent, t);
		if (c > 0) {
			tf.set(t, c);
			corpus.df.set(t, (corpus.df.get(t) ?? 0) + 1);
		}
	}
	corpus.N += 1;
	corpus.totalLen += lowerContent.length;
	return tf;
}

/**
 * 单篇文档的 BM25 相关度。语料需在扫描完成后才调用（df/N/avgdl 完整）。
 * @param tf        该文档的 per-term 词频（来自 observeDoc）
 * @param dl        该文档长度（字符数）
 * @param titleHit  标题/文件名是否命中任一查询词
 */
export function bm25Score(tf: Map<string, number>, corpus: RankCorpus, dl: number, titleHit: boolean): number {
	if (!tf || tf.size === 0) return titleHit ? TITLE_HIT_BONUS : 0;
	const N = Math.max(1, corpus.N);
	const avgdl = corpus.totalLen > 0 ? corpus.totalLen / N : 1;
	let score = 0;
	for (const [term, f] of tf) {
		if (!(f > 0)) continue;
		const df = Math.min(N, corpus.df.get(term) ?? 0);
		// idf 恒为正（df 最大等于 N 时仍 > 0）
		const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
		const denom = f + BM25_K1 * (1 - BM25_B + BM25_B * (dl / (avgdl || 1)));
		score += idf * ((f * (BM25_K1 + 1)) / (denom || 1));
	}
	if (titleHit) score += TITLE_HIT_BONUS;
	return score;
}
