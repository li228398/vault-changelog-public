// 普通搜索结果集内的「内容完全相同」自动标重。
// 与 doc-dup / 忽略列表同源：先 normalizeForDup 再 hashNormText（避免重复造归一化口径）。
import { hashNormText, normalizeForDup } from "./doc-dup";

export interface DupInput {
	/** 结果在 matches 中的下标（与渲染、选中共用同一套 idx）。 */
	index: number;
	/** 用于比对的文本：普通模式取命中段落全文，标题模式取标题文本。 */
	text: string;
}

/**
 * 结果集内自动标重：把**整段归一化后完全相同**的条目归为一组；
 * 若开启 nearThreshold，则把相似度（重叠系数）达到阈值、但不完全一致的条目也并入同组。
 *
 * - 只比较整段（不是局部重叠），所以「同一句释义嵌在不同段落」不会误标；
 * - 短于 minNormLength 的片段不标（阈值防噪，对齐 docDupMinLength）；
 * - 出现在 ignored（归一化文本指纹）里的整组跳过——给用户否决权消化合法同文假阳性；
 * - 近重复用 2-gram 重叠系数（与 duplicate-detect 同口径），并用长度差粗筛 + 候选上限
 *   控制开销，避免大结果集下 O(n²) 卡顿。
 *
 * 返回 match index -> 同组全部 index（含自身）；长度 < 2 的组不出现。
 * 纯函数、不碰 DOM，便于单测。
 */
const NEAR_MAX_CANDIDATES = 600;

export function groupDuplicateMatches(
	inputs: DupInput[],
	opts: { minNormLength: number; ignored?: Set<string>; nearThreshold?: number },
): Map<number, number[]> {
	const min = opts.minNormLength;
	const near = typeof opts.nearThreshold === "number" ? opts.nearThreshold : undefined;

	// 归一化 + 过滤 + 精确同 hash 聚类（与旧行为一致）
	const norms: { idx: number; norm: string; hash: string }[] = [];
	const byHash = new Map<string, number[]>();
	for (const it of inputs) {
		const norm = normalizeForDup(it.text);
		if (norm.length < min) continue;
		const hash = hashNormText(norm);
		if (opts.ignored && opts.ignored.has(hash)) continue;
		norms.push({ idx: it.index, norm, hash });
		const arr = byHash.get(hash);
		if (arr) arr.push(it.index);
		else byHash.set(hash, [it.index]);
	}

	// 并查集：精确相同 + （开启时）近似相似 都并入同组
	const parent = new Map<number, number>();
	const find = (x: number): number => {
		let r = x;
		while (parent.get(r) !== r) r = parent.get(r)!;
		return r;
	};
	const union = (a: number, b: number): void => {
		const ra = find(a);
		const rb = find(b);
		if (ra !== rb) parent.set(ra, rb);
	};
	for (const n of norms) parent.set(n.idx, n.idx);
	for (const idxs of byHash.values()) {
		for (let i = 1; i < idxs.length; i++) union(idxs[0], idxs[i]);
	}

	// 近重复：仅在开启且候选不爆炸时做两两比较；长度差粗筛先砍掉大半
	if (near !== undefined && norms.length <= NEAR_MAX_CANDIDATES) {
		for (let i = 0; i < norms.length; i++) {
			for (let j = i + 1; j < norms.length; j++) {
				const a = norms[i];
				const b = norms[j];
				if (Math.abs(a.norm.length - b.norm.length) > Math.max(8, a.norm.length * 0.5)) continue;
				if (shingleSimilarity(a.norm, b.norm) >= near) union(a.idx, b.idx);
			}
		}
	}

	const groups = new Map<number, number[]>();
	for (const n of norms) {
		const r = find(n.idx);
		const arr = groups.get(r);
		if (arr) arr.push(n.idx);
		else groups.set(r, [n.idx]);
	}
	const out = new Map<number, number[]>();
	for (const idxs of groups.values()) {
		if (idxs.length >= 2) for (const i of idxs) out.set(i, idxs);
	}
	return out;
}

/** 两段归一化文本的相似度：2-gram 重叠系数 = 交集 / min(|A|,|B|)（与 duplicate-detect 同口径）。 */
export function shingleSimilarity(a: string, b: string): number {
	const sa = shingleSet(a);
	const sb = shingleSet(b);
	const min = Math.min(sa.size, sb.size);
	if (min === 0) return 0;
	let inter = 0;
	for (const x of sa) if (sb.has(x)) inter++;
	return inter / min;
}

function shingleSet(s: string): Set<string> {
	const set = new Set<string>();
	if (s.length <= 1) {
		if (s.length === 1) set.add(s);
		return set;
	}
	for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
	return set;
}

/** 单条文本的指纹（与分组、忽略列表完全同源）。 */
export function dupHashOf(text: string): string {
	return hashNormText(normalizeForDup(text));
}
