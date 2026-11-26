// 跨文档「片段级」重复索引（纯函数，不依赖 obsidian，可单测）。
// ------------------------------------------------------------------
// 与另两条判重线的分工：
//   · duplicate-detect.ts：**文件级**（哪几篇像）
//   · doc-dup.ts：**本文档内**自相似片段
//   · 本模块：**跨文档**的片段级重复 —— 同一段出现在 ≥2 个不同文件里
//
// 粒度刻意选「块 = 空行分隔的整段」而不是任意子串：
//   ① 与判重口径同源（沿用 `normalizeForDup` + `buildMask`）；
//   ② 整段级结果将来才能安全地「引用化」（行内片段会在阅读模式撑成块级嵌入）。
//
// ⚠️ **体积纪律（v5，用户核心诉求）**：
//   本索引**只存指纹与位置，不存正文、也不存归一化文本**。
//   归一化文本 ≈ 正文副本，全库存下来等于把整个库再复制一份 —— 内存与落盘都不可接受。
//   展示需要的原文由管理器按 offset **按需**从源文件截取并缓存（只缓存真正成组的那些）。
//
// 设计来源：`文档储存/2026-10-08/缓存索引与全库重复片段-可行性.md`（v5 性能与体积章）。
import { buildMask, hashNormText, headingMaskOf, normalizeForDup, stripLinks } from "./doc-dup";

/** 一处出现（原文 offset + 行号）。 */
export interface FragLoc {
	path: string;
	/** 起点（含） */
	from: number;
	/** 终点（不含） */
	to: number;
	/** 行号（1 起） */
	line: number;
}

/** 紧凑片段：只有指纹与位置（不存正文 / 归一化文本）。 */
export interface FragItem {
	hash: string;
	from: number;
	to: number;
	line: number;
}

/** 单篇的索引结果（带 mtime，供增量失效判断）。 */
export interface FragFileIndex {
	path: string;
	mtime: number;
	items: FragItem[];
}

/** 一个跨文档重复组（不含正文：展示时按需取，见管理器 previewFor）。 */
export interface FragGroup {
	hash: string;
	locs: FragLoc[];
	/** 涉及几个不同文件（≥2 才算跨文档重复） */
	files: number;
}

/** 行首表 + 二分：避免每个位置都切一次全文。 */
export function makeLineLookup(content: string): (index: number) => number {
	const starts: number[] = [0];
	for (let i = 0; i < content.length; i++) {
		if (content[i] === "\n") starts.push(i + 1);
	}
	return (index: number): number => {
		let lo = 0;
		let hi = starts.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (starts[mid] <= index) lo = mid;
			else hi = mid - 1;
		}
		return lo + 1;
	};
}

/** 段：空行分隔的文本块（带原文 offset 范围）。 */
export interface ParaRange {
	from: number;
	to: number;
	raw: string;
}

/** 按空行切段（带 offset）。 */
export function splitParas(content: string): ParaRange[] {
	const out: ParaRange[] = [];
	const re = /\n[ \t]*\n/g;
	let start = 0;
	let m: RegExpExecArray | null;
	while ((m = re.exec(content)) !== null) {
		const raw = content.slice(start, m.index);
		if (raw.trim()) out.push({ from: start, to: m.index, raw });
		start = m.index + m[0].length;
	}
	const tail = content.slice(start);
	if (tail.trim()) out.push({ from: start, to: content.length, raw: tail });
	return out;
}

/**
 * 提取一篇正文里参与「跨文档判重」的片段。
 * 排除：被屏蔽区（frontmatter / 围栏代码 / 行内代码 / 数学块 / **双链**）覆盖的段、标题行开头的段、长度不足的段。
 *
 * 性能要点（v5）：**先按原文长度早退，再做归一化** —— 归一化是逐字符的，是这里最贵的一步；
 * 归一化只会变短，所以「原文长度 < 阈值」时必然不达标，可以直接跳过，省掉绝大部分无用归一化。
 *
 * @param ignoreLinks 双链是否屏蔽（默认 true，用户 2026-10-13 要求忽略双链）
 * @param ignoreHeadings 标题行是否屏蔽（默认 true，用户 2026-10-16「忽略大纲」）
 */
export function extractFileFragments(
	content: string,
	path: string,
	minLength: number,
	ignoreLinks = true,
	ignoreHeadings = true,
): FragItem[] {
	// ignoreLinks: 双链 / 嵌入的文字不参与判重（默认 true，用户 2026-10-13 要求忽略双链）
	// ignoreHeadings: 标题行不参与判重（默认 true，用户 2026-10-16 要求「忽略大纲」避让超级大纲）
	if (!content) return [];
	const masked = buildMask(content);
	// 标题行的行级屏蔽（含"标题 + 正文挤在一段"的情况；整段跳过，宁可漏不可比错）
	const hmasked = ignoreHeadings ? headingMaskOf(content) : null;
	const lineOf = makeLineLookup(content);
	const out: FragItem[] = [];
	for (const p of splitParas(content)) {
		// 标题行开头的段：标题重复多为噪声，且引用化价值低
		if (ignoreHeadings && /^\s{0,3}#{1,6}\s/.test(p.raw)) continue;
		// ① 便宜的早退：原文都不够长，归一化后只会更短
		if (p.raw.length < minLength) continue;
		// ② 段落里只要碰到屏蔽区（含标题行）就整段跳过（宁可漏，不可比错）
		let hitMask = false;
		for (let i = p.from; i < p.to; i++) {
			if (masked[i] || hmasked?.[i]) {
				hitMask = true;
				break;
			}
		}
		if (hitMask) continue;
		// 双链口径（用户 2026-10-13）：链接文字不参与判重 —— 段级提取不需要保位置，
		// 直接 stripLinks 后再归一化即可（与 doc-dup 的「不切段、只剔除」同一口径）。
		const norm = normalizeForDup(ignoreLinks ? stripLinks(p.raw) : p.raw);
		if (norm.length < minLength) continue;
		out.push({ hash: hashNormText(norm), from: p.from, to: p.to, line: lineOf(p.from) });
	}
	return out;
}

/**
 * 把多篇的片段汇总成**跨文档**重复组。
 * 只保留「出现在 ≥2 个不同文件」的组（同篇内部自重复归「本文重复」）。
 * 内部按哈希聚合，单次 O(片段总数) —— 调用方应**只在需要时调一次**，不要每批都调（v5 修掉的平方级坑）。
 */
export function groupFragments(files: Iterable<FragFileIndex>): FragGroup[] {
	const byHash = new Map<string, { locs: FragLoc[]; paths: Set<string> }>();
	for (const f of files) {
		for (const it of f.items) {
			let g = byHash.get(it.hash);
			if (!g) {
				g = { locs: [], paths: new Set() };
				byHash.set(it.hash, g);
			}
			g.locs.push({ path: f.path, from: it.from, to: it.to, line: it.line });
			g.paths.add(f.path);
		}
	}
	const out: FragGroup[] = [];
	for (const [hash, g] of byHash) {
		if (g.paths.size < 2) continue; // 只在同一个文件里重复 → 不算跨文档
		const locs = [...g.locs].sort((a, b) =>
			a.path === b.path ? a.from - b.from : a.path.localeCompare(b.path),
		);
		out.push({ hash, locs, files: g.paths.size });
	}
	// 稳定排序：涉及文件多 → 出现处多 → 哈希（保证列表不跳）
	out.sort((a, b) => b.files - a.files || b.locs.length - a.locs.length || a.hash.localeCompare(b.hash));
	return out;
}
