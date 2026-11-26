/**
 * 领域名相似度（S1 · v4 决策）。
 *
 * 三档信号只用来给「插入领域」的候选**排序**，绝不用于自动合并：
 * 实测「政治 ~ 政治学」的 2-gram 重叠也是 1.00，自动合并会硬并掉两个真领域。
 * 阈值也不做「准不准新建」的门禁 —— 没有候选才出现「＋ 新建」。
 */

export type DomainSignal = "exact" | "alias" | "contain" | "shingle" | "root";

export interface DomainLike {
	id: string;
	name: string;
	aliases?: string[];
	disabled?: boolean;
}

export interface RankedDomain {
	id: string;
	name: string;
	score: number;
	signal: DomainSignal;
}

function shingle(s: string): Set<string> {
	const t = new Set<string>();
	if (s.length <= 1) {
		if (s.length === 1) t.add(s);
		return t;
	}
	for (let i = 0; i < s.length - 1; i++) t.add(s.slice(i, i + 2));
	return t;
}

/** 2-gram 重叠系数：交集 / min(|A|,|B|)。中文短词不需要分词，包含关系天然满分。 */
export function shingleSimilarity(a: string, b: string): number {
	const A = shingle(a);
	const B = shingle(b);
	const min = Math.min(A.size, B.size);
	if (!min) return 0;
	let n = 0;
	for (const x of A) if (B.has(x)) n++;
	return n / min;
}

/** 是否共享任意 2 字连续词根（补「联邦司法 ~ 联邦法院」只有 0.33 的漏网）。 */
export function sharedRoot(a: string, b: string): boolean {
	if (a.length < 2 || b.length < 2) return false;
	for (let i = 0; i < a.length - 1; i++) {
		if (b.includes(a.slice(i, i + 2))) return true;
	}
	return false;
}

const SIGNAL_ORDER: Record<DomainSignal, number> = {
	exact: 5,
	alias: 4,
	contain: 3,
	shingle: 2,
	root: 1,
};

/**
 * 返回按「信号强度 → 分数」降序的候选；无信号的领域不返回。
 * 停用领域默认排除（历史仍可由 DomainStore.resolveByName 查到）。
 */
export function rankDomainCandidates(
	query: string,
	domains: DomainLike[],
	opts?: { includeDisabled?: boolean },
): RankedDomain[] {
	const q = (query ?? "").trim();
	if (!q) return [];
	const out: RankedDomain[] = [];
	for (const d of domains) {
		if (!d || typeof d.name !== "string" || !d.name) continue;
		if (d.disabled && !opts?.includeDisabled) continue;
		const name = d.name.trim();
		const aliases = (d.aliases ?? [])
			.filter((a): a is string => typeof a === "string" && !!a.trim())
			.map((a) => a.trim());

		let signal: DomainSignal | null = null;
		let score = 0;
		if (name === q) {
			signal = "exact";
			score = 1;
		} else if (aliases.some((a) => a === q)) {
			signal = "alias";
			score = 1;
		} else if (name.includes(q) || q.includes(name) || aliases.some((a) => a.includes(q) || q.includes(a))) {
			signal = "contain";
			score = Math.max(shingleSimilarity(name, q), 0.5);
		} else {
			const s = shingleSimilarity(name, q);
			const aliasScore = aliases.length
				? Math.max(...aliases.map((a) => shingleSimilarity(a, q)))
				: 0;
			const best = Math.max(s, aliasScore);
			if (best >= 0.5) {
				signal = "shingle";
				score = best;
			} else if (sharedRoot(name, q) && best >= 0.3) {
				signal = "root";
				score = Math.max(best, 0.3);
			}
		}
		if (!signal) continue;
		out.push({ id: d.id, name, score: Math.min(1, Math.max(0, score)), signal });
	}
	out.sort(
		(a, b) =>
			SIGNAL_ORDER[b.signal] - SIGNAL_ORDER[a.signal] ||
			b.score - a.score ||
			a.name.localeCompare(b.name, "zh"),
	);
	return out;
}
