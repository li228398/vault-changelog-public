// 跨文档「**相似**片段」（第 3 步）：不要求一字不差，按相似度判定。
// ------------------------------------------------------------------
// 与第 1 步（完全相同）的分工：**哈希相等**归第 1 步；这里只找"归一化后仍不完全相等、但高度相似"的段。
//
// ⚠️ 天生会爆炸：任意两段两两比对是 O(N²)。所以本模块的核心是**四道闸门**，而不是只靠阈值：
//   ① 最小长度（短的"相似"都是噪声）
//   ② 长度分桶：只在相邻桶之间比（长度差太大不可能是同一段的变体）
//   ③ 采样瓦片倒排：**每片段只取 4 个 8 字瓦片**（不是全量 bigram —— 那才是被实测否决的 5GB 倒排）
//      + 高频瓦片（>200 段共有）直接跳过（没有区分度）
//   ④ 每片段只留**最佳搭档** + 结果总量上限
//
// 只在**扫描时**用：不落盘、不进常驻索引（符合 v5 体积纪律）。
// 相似度口径与文件级近似判重同源（2-gram 重叠系数 = 交集 / min），保证"文件级"与"片段级"语义一致。
import { buildMask, headingMaskOf, normalizeForDup, stripLinks } from "./doc-dup";
import { makeLineLookup, splitParas, type FragLoc } from "./fragment-index";

/** 参与相似度比对的片段（含归一化文本与原文；只在扫描期间存在于内存）。 */
export interface NearFrag {
	path: string;
	/** 归一化文本（比对用） */
	norm: string;
	/** 原文（展示用） */
	raw: string;
	from: number;
	to: number;
	line: number;
}

export interface FragNearGroup {
	/** 两处（按路径 → 起点排序） */
	locs: FragLoc[];
	/** 涉及文件数（恒为 2：只看跨文件） */
	files: number;
	/** 相似度 0~1 */
	score: number;
	/** 展示用原文（取第一处） */
	preview: string;
}

export interface NearOpts {
	/** 相似度阈值（0~1，越大越严） */
	threshold: number;
	/** 最多返回多少组 */
	maxGroups: number;
}

/**
 * 提取一篇里参与「相似判定」的段落（带归一化文本与原文）。
 * 与 `extractFileFragments` 同口径（屏蔽区 / 标题 / 早退），但**额外带正文** —— 相似度必须比文本，
 * 而这些正文只在扫描期间存在于内存，**不落盘**（v5 体积纪律）。
 */
export function extractNearFrags(
	content: string,
	path: string,
	minLength: number,
	ignoreLinks = true,
	ignoreHeadings = true,
): NearFrag[] {
	if (!content) return [];
	const masked = buildMask(content);
	// 标题行屏蔽（默认开，用户 2026-10-16「忽略大纲」）：与 extractFileFragments 同口径
	const hmasked = ignoreHeadings ? headingMaskOf(content) : null;
	const lineOf = makeLineLookup(content);
	const out: NearFrag[] = [];
	for (const p of splitParas(content)) {
		if (ignoreHeadings && /^\s{0,3}#{1,6}\s/.test(p.raw)) continue;
		if (p.raw.length < minLength) continue;
		let hitMask = false;
		for (let i = p.from; i < p.to; i++) {
			if (masked[i] || hmasked?.[i]) {
				hitMask = true;
				break;
			}
		}
		if (hitMask) continue;
		const norm = normalizeForDup(ignoreLinks ? stripLinks(p.raw) : p.raw);
		if (norm.length < minLength) continue;
		out.push({ path, norm, raw: p.raw.trim(), from: p.from, to: p.to, line: lineOf(p.from) });
	}
	return out;
}

/** 瓦片长度（8 字）与每段采样个数（4 个）。 */
const SHINGLE = 8;
const SAMPLES = 4;
/** 长度分桶大小：只在相邻桶（±1）之间比较。 */
const LEN_BUCKET = 16;
/** 单个瓦片命中超过这么多段 → 认定无区分度，跳过。 */
const SHINGLE_MAX_HITS = 200;
/** 候选对上限：防止极端情况下比对量失控。 */
const MAX_PAIRS = 20_000;

/** 采样瓦片：在归一化文本上均匀取 SAMPLES 个 8 字片段。 */
export function shinglesFor(norm: string): string[] {
	if (!norm || norm.length < SHINGLE) return [];
	const out: string[] = [];
	const step = Math.max(1, Math.floor(norm.length / (SAMPLES + 1)));
	for (let i = 1; i <= SAMPLES; i++) {
		const at = Math.min(Math.max(0, norm.length - SHINGLE), i * step);
		out.push(norm.slice(at, at + SHINGLE));
	}
	return [...new Set(out)].filter((s) => s.length === SHINGLE);
}

function bucketOf(len: number): number {
	return Math.floor(len / LEN_BUCKET);
}

/** 2-gram 集合。 */
function bigrams(s: string): Set<string> {
	const out = new Set<string>();
	for (let i = 0; i + 2 <= s.length; i++) out.add(s.slice(i, i + 2));
	return out;
}

/** 重叠系数：|A∩B| / min(|A|,|B|)（与文件级近似判重同源）。 */
export function overlapCoef(a: string, b: string): number {
	const A = bigrams(a);
	const B = bigrams(b);
	if (!A.size || !B.size) return 0;
	const [small, big] = A.size <= B.size ? [A, B] : [B, A];
	let inter = 0;
	for (const g of small) if (big.has(g)) inter++;
	return inter / small.size;
}

/**
 * 生成候选对：共享至少一个瓦片 + 长度桶相邻 + **跨文件**。
 * 返回的下标对按 (i<j)，且已去重。
 */
export function candidatePairs(frags: NearFrag[]): Array<[number, number]> {
	const byShingle = new Map<string, number[]>();
	for (let i = 0; i < frags.length; i++) {
		for (const s of shinglesFor(frags[i].norm)) {
			const arr = byShingle.get(s);
			if (arr) arr.push(i);
			else byShingle.set(s, [i]);
		}
	}
	const seen = new Set<string>();
	const out: Array<[number, number]> = [];
	for (const idxs of byShingle.values()) {
		if (idxs.length < 2 || idxs.length > SHINGLE_MAX_HITS) continue;
		for (let a = 0; a < idxs.length; a++) {
			for (let b = a + 1; b < idxs.length; b++) {
				const i = Math.min(idxs[a], idxs[b]);
				const j = Math.max(idxs[a], idxs[b]);
				if (i === j) continue;
				if (frags[i].path === frags[j].path) continue; // 只看跨文件
				if (Math.abs(bucketOf(frags[i].norm.length) - bucketOf(frags[j].norm.length)) > 1) continue;
				const key = `${i}:${j}`;
				if (seen.has(key)) continue;
				seen.add(key);
				out.push([i, j]);
				if (out.length >= MAX_PAIRS) return out;
			}
		}
	}
	return out;
}

/**
 * 找出跨文档的**相似**片段组。
 * 每片段只保留**分数最高**的一个搭档 —— 否则一条常见段落会刷出几十条结果（用户明确不要"天量"）。
 */
export function findNearGroups(frags: NearFrag[], opts: NearOpts): FragNearGroup[] {
	const threshold = Math.max(0, Math.min(1, opts.threshold));
	const pairs = candidatePairs(frags);
	// 每个片段的最佳搭档
	const best = new Map<number, { other: number; score: number }>();
	for (const [i, j] of pairs) {
		const score = overlapCoef(frags[i].norm, frags[j].norm);
		if (score < threshold) continue;
		for (const [a, b] of [
			[i, j],
			[j, i],
		] as Array<[number, number]>) {
			const cur = best.get(a);
			if (!cur || score > cur.score) best.set(a, { other: b, score });
		}
	}
	// 还原成对（避免 A→B 与 B→A 重复出结果）
	const emitted = new Set<string>();
	const out: FragNearGroup[] = [];
	for (const [a, rec] of best) {
		const b = rec.other;
		const i = Math.min(a, b);
		const j = Math.max(a, b);
		const key = `${i}:${j}`;
		if (emitted.has(key)) continue;
		// 只有当双方都认定对方是最佳搭档时才输出，进一步去重
		const back = best.get(b);
		if (!back || back.other !== a) continue;
		emitted.add(key);
		const A = frags[i];
		const B = frags[j];
		const locs: FragLoc[] = [
			{ path: A.path, from: A.from, to: A.to, line: A.line },
			{ path: B.path, from: B.from, to: B.to, line: B.line },
		];
		out.push({
			locs,
			files: 2,
			score: rec.score,
			preview: A.raw.replace(/\s+/g, " ").trim(),
		});
	}
	out.sort((x, y) => y.score - x.score || x.locs[0].path.localeCompare(y.locs[0].path));
	return out.slice(0, Math.max(1, opts.maxGroups));
}
