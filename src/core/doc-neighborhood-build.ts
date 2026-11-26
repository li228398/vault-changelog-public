/**
 * 局部关系（多来源邻居）的纯逻辑层（2026-11-17）。
 * 零 Obsidian 依赖、可单测。落位见规格 `文档储存/2026-11-17/局部关系-功能规格.md`。
 *
 * 只做「这篇笔记周围有哪几篇」，按共享关键词数 / 共变次数排序，行内带证据。
 * 刻意不做：同文件夹（用户已拒绝）、全文相似、双链强推、PMI/图中心性、环形图。
 *
 * 算法要点（规格 §4.1）：
 * - 关键词倒排一次 O(N×tags)：`keywordOf` 取 `<根>/<领域>/<关键词>` 的第 2 段，
 *   `kwKey` 归一化小写防 `联邦`/`Federal` 碎裂；evidence 保留关键词原名给用户认。
 * - 同领域降权：领域相同但无共享关键词 → score=1、排最后。
 * - 归一化路径分隔符，中心笔记自己绝不入榜。
 */

import { domainOf, keywordOf, kwKey } from "./knowledge-map-build";

/** 邻居关系来源。 */
export type NeighborVia = "cochange" | "keyword" | "domain" | "link-out" | "link-in";

/** 一条邻居（跨来源合并后的最终形态）。 */
export interface NeighborItem {
	path: string;
	/** 主导来源（多来源命中取强度最高，用于左侧图标）。 */
	via: NeighborVia;
	/** 命中的全部来源（UI 可显示双徽章）。 */
	vias: NeighborVia[];
	/** 强度分：cochange=共同提交数；keyword=共享关键词数；domain=1；link=1。 */
	score: number;
	/** 证据，行内显示「凭什么相关」。 */
	evidence: string[];
	/** 排序兜底：最后修改时间（ms），score 相同时新的在前。 */
	ts?: number;
}

/** 一个关系节（对应 UI 一个可折叠分组）。 */
export interface NeighborSection {
	key: NeighborVia | "other";
	label: string;
	icon: string;
	tip: string;
	items: NeighborItem[];
	truncated: number;
}

/** git 共变索引（P2 用；类型先定义，避免二次改契约）。 */
export interface CochangeIndex {
	commits: Map<string, string[]>;
	pathToCommits: Map<string, string[]>;
	head: string;
	since: string;
}

/** 归一化库内路径：反斜杠 → 正斜杠、去前导 `./`。用于 `a/b.md` 与 `a\b.md` 对齐。 */
function normPath(p: string): string {
	return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * 从原始 git log 构建共变索引，并做规格 §6 的四条噪音过滤（可单测，git-backend 只负责取数）。
 * 每条 raw commit 的 paths 应已归一化到 vault 路径（重命名两段都要传入）。
 */
export function buildCochangeIndexFromLog(
	raw: Array<{ hash: string; paths: string[]; message?: string }>,
	opts?: { maxFilesPerCommit?: number; minShared?: number; head?: string; since?: string; configPaths?: string[] },
): CochangeIndex {
	const maxFiles = opts?.maxFilesPerCommit ?? 20;
	const configPaths = (opts?.configPaths ?? [".obsidian/", ".trash/"]).map(normPath);
	const weakMsg = /^(chore|style|format|lint|revert|批量|整理格式)/i;
	const isConfigOnly = (paths: string[]): boolean =>
		paths.length > 0 && paths.every((p) => configPaths.some((c) => p.startsWith(c)));

	const commits = new Map<string, string[]>();
	const pathToCommits = new Map<string, string[]>();
	for (const c of raw) {
		// 规则 1：超宽提交（批量/迁移）整条丢弃
		if (c.paths.length > maxFiles) continue;
		// 规则 3：纯配置/模板提交丢弃
		if (isConfigOnly(c.paths)) continue;
		// 规则 4：提交信息弱过滤（chore/style/批量…）
		if (c.message && weakMsg.test(c.message.trim())) continue;
		// 去重 + 归一化
		const paths = [...new Set(c.paths.map(normPath))];
		if (paths.length === 0) continue;
		commits.set(c.hash, paths);
		for (const p of paths) {
			const arr = pathToCommits.get(p) ?? [];
			arr.push(c.hash);
			pathToCommits.set(p, arr);
		}
	}
	return {
		commits,
		pathToCommits,
		head: opts?.head ?? "",
		since: opts?.since ?? "",
	};
}

/** 关键词倒排：`kwKey` → 归一化 path[]（同一笔记同一归一化词只记一次）。 */
function buildKeywordIndex(
	allNotes: Array<{ path: string; tags: string[] }>,
	roots?: string[],
): Map<string, string[]> {
	const inv = new Map<string, Set<string>>();
	for (const note of allNotes) {
		const path = normPath(note.path);
		for (const tag of note.tags ?? []) {
			const kw = keywordOf(tag, roots);
			if (!kw) continue;
			const key = kwKey(kw);
			if (!key) continue;
			let set = inv.get(key);
			if (!set) inv.set(key, (set = new Set<string>()));
			set.add(path); // Set 保证同笔记同一归一化词只记一次
		}
	}
	const out = new Map<string, string[]>();
	for (const [k, v] of inv) out.set(k, [...v]);
	return out;
}

/**
 * 关键词邻居 + 同领域邻居。
 * 返回两个数组：keyword（共享关键词，按共享数降序）与 domain（同领域无共享词，score=1 排最后）。
 * 中心笔记自己永不入榜；证据保留关键词/领域原名（不显示归一化 key）。
 */
export function buildKeywordNeighbors(
	target: { path: string; tags: string[]; ts?: number },
	allNotes: Array<{ path: string; tags: string[]; ts?: number }>,
	opts?: { roots?: string[]; limit?: number; includeDomain?: boolean },
): { keyword: NeighborItem[]; domain: NeighborItem[] } {
	const roots = opts?.roots;
	const limit = opts?.limit ?? 20;
	const targetPath = normPath(target.path);

	// 中心笔记的关键词：归一化 key → 原名（evidence 用，取第一次出现的原名）
	const targetKw = new Map<string, string>();
	for (const tag of target.tags ?? []) {
		const kw = keywordOf(tag, roots);
		if (!kw) continue;
		const key = kwKey(kw);
		if (key && !targetKw.has(key)) targetKw.set(key, kw);
	}
	const targetDomains = new Map<string, string>();
	for (const tag of target.tags ?? []) {
		const dom = domainOf(tag, roots);
		if (!dom) continue;
		const key = kwKey(dom);
		if (key && !targetDomains.has(key)) targetDomains.set(key, dom);
	}

	const inv = buildKeywordIndex(allNotes, roots);
	// path → 累计共享分 + 共享关键词原名（去重，保序）
	const kwScore = new Map<string, { score: number; evidence: string[]; ts?: number }>();
	for (const [key, orig] of targetKw) {
		const paths = inv.get(key);
		if (!paths) continue;
		for (const path of paths) {
			if (path === targetPath) continue;
			let acc = kwScore.get(path);
			if (!acc) kwScore.set(path, (acc = { score: 0, evidence: [] }));
			acc.score += 1;
			if (!acc.evidence.includes(orig)) acc.evidence.push(orig);
		}
	}

	const tsOf = new Map<string, number>();
	for (const n of allNotes) {
		tsOf.set(normPath(n.path), n.ts ?? 0);
	}
	const cmp = (a: NeighborItem, b: NeighborItem): number =>
		b.score - a.score || (b.ts ?? 0) - (a.ts ?? 0) || a.path.localeCompare(b.path);

	const keyword: NeighborItem[] = [...kwScore.entries()]
		.map(([path, acc]) => ({
			path,
			via: "keyword" as const,
			vias: ["keyword" as NeighborVia],
			score: acc.score,
			evidence: acc.evidence.slice(0, 3),
			ts: tsOf.get(path),
		}))
		.sort(cmp)
		.slice(0, limit);

	// 同领域：有关键词的不算（已在 keyword 节），只补「领域相同但关键词无交集」的弱关系。
	const domain: NeighborItem[] = [];
	if (opts?.includeDomain !== false && targetDomains.size > 0) {
		const domainHits = new Map<string, { dom: string; ts?: number }>();
		for (const note of allNotes) {
			const path = normPath(note.path);
			if (path === targetPath || kwScore.has(path)) continue;
			for (const tag of note.tags ?? []) {
				const dom = domainOf(tag, roots);
				if (!dom) continue;
				const key = kwKey(dom);
				if (!key || !targetDomains.has(key)) continue;
				if (!domainHits.has(path)) {
					domainHits.set(path, { dom: targetDomains.get(key)!, ts: tsOf.get(path) });
				}
				break;
			}
		}
		for (const [path, hit] of domainHits) {
			domain.push({
				path,
				via: "domain",
				vias: ["domain"],
				score: 1,
				evidence: [`同领域：${hit.dom}`],
				ts: hit.ts,
			});
		}
		domain.sort(cmp);
		if (domain.length > limit) domain.length = limit;
	}

	return { keyword, domain };
}

/** 共变邻居（P2 接线用）：按共同提交次数排序，过滤噪音由索引构建时完成。 */
export function buildCochangeNeighbors(
	index: CochangeIndex,
	targetPath: string,
	opts?: { limit?: number; minShared?: number },
): NeighborItem[] {
	const minShared = opts?.minShared ?? 2;
	const limit = opts?.limit ?? 20;
	const target = normPath(targetPath);
	const mine = index.pathToCommits.get(target) ?? [];
	const counts = new Map<string, number>();
	for (const hash of mine) {
		const paths = index.commits.get(hash) ?? [];
		for (const p of paths) {
			const other = normPath(p);
			if (other === target) continue;
			counts.set(other, (counts.get(other) ?? 0) + 1);
		}
	}
	return [...counts.entries()]
		.filter(([, n]) => n >= minShared)
		.map(([path, n]) => ({
			path,
			via: "cochange" as const,
			vias: ["cochange" as NeighborVia],
			score: n,
			evidence: [`一起改过 ${n} 次`],
		}))
		.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
		.slice(0, limit);
}

/**
 * 跨来源合并 + 统一排序：同 path 去重，来源叠加到 vias，score 取最大，
 * via 取强度最高的来源（cochange > keyword > link > domain）。
 */
export function mergeNeighbors(
	sections: Array<{ via: NeighborVia; items: NeighborItem[]; weight?: number }>,
	opts?: { limit?: number },
): NeighborItem[] {
	const rank: Record<NeighborVia, number> = {
		cochange: 4,
		keyword: 3,
		"link-out": 2,
		"link-in": 2,
		domain: 1,
	};
	const merged = new Map<string, NeighborItem>();
	for (const sec of sections) {
		for (const it of sec.items) {
			const path = normPath(it.path);
			const prev = merged.get(path);
			if (!prev) {
				merged.set(path, {
					...it,
					path,
					vias: [sec.via],
					via: sec.via,
					score: it.score,
				});
				continue;
			}
			if (!prev.vias.includes(sec.via)) prev.vias.push(sec.via);
			if (rank[sec.via] > rank[prev.via]) prev.via = sec.via;
			prev.score = Math.max(prev.score, it.score);
			for (const e of it.evidence) if (!prev.evidence.includes(e)) prev.evidence.push(e);
			prev.ts = Math.max(prev.ts ?? 0, it.ts ?? 0);
		}
	}
	const out = [...merged.values()].sort(
		(a, b) => b.score - a.score || (b.ts ?? 0) - (a.ts ?? 0) || a.path.localeCompare(b.path),
	);
	return opts?.limit ? out.slice(0, opts.limit) : out;
}

/** 把各类来源装配成 UI 节：空节过滤、超上限标注 truncated。 */
export function buildNeighborSections(
	input: {
		keyword: NeighborItem[];
		domain: NeighborItem[];
		cochange: NeighborItem[];
		links: NeighborItem[];
	},
	opts?: { limitPerSection?: number },
): NeighborSection[] {
	const limit = opts?.limitPerSection ?? 20;
	const defs: Array<{ key: NeighborVia; label: string; icon: string; tip: string; items: NeighborItem[] }> = [
		{
			key: "cochange",
			label: "同批变更",
			icon: "git-commit-horizontal",
			tip: "近 12 个月里和这篇笔记在同一提交中一起改动的笔记（已排除单次超过 20 文件的批量提交）",
			items: input.cochange ?? [],
		},
		{
			key: "keyword",
			label: "共享关键词",
			icon: "tags",
			tip: "与这篇笔记共享 `关键词/领域/关键词` 标签的笔记，按共享关键词数排序",
			items: input.keyword ?? [],
		},
		{
			key: "domain",
			label: "同领域",
			icon: "folder-open",
			tip: "同属一个领域、但没有共享关键词的笔记（弱关系，排最后）",
			items: input.domain ?? [],
		},
	];
	const sections: NeighborSection[] = [];
	for (const d of defs) {
		if (d.items.length === 0) continue; // 空节不渲染（chip 计数由视图层另算）
		sections.push({
			key: d.key,
			label: d.label,
			icon: d.icon,
			tip: d.tip,
			items: d.items.slice(0, limit),
			truncated: Math.max(0, d.items.length - limit),
		});
	}
	return sections;
}
