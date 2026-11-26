// 收件箱「待清理」分区的纯判定（刻意不 import obsidian，全部可单测）。
//
// 与 core/note-cleanup 同口径：空文件看字节/字数，待废弃看 frontmatter 关键词；
// 排除逻辑复用未完成笔记视图同一套（文件夹 / 标签 / 忽略路径），避免两处口径对不上。
// 视图只负责把每篇笔记的 {path,size,words,frontmatter,tags} 抽出来塞进来，不在这里碰 Obsidian。

import { isEmptyNote, isDeprecatedFrontmatter } from "./note-cleanup";

export interface CleanupInput {
	path: string;
	size: number | undefined;
	words: number;
	frontmatter: Record<string, unknown> | null;
	tags: string[];
}

export interface CleanupExcludeCfg {
	excludeFolders: string[];
	excludeTags: string[];
	ignoredPaths: string[];
}

/**
 * 是否命中排除范围（与未完成笔记视图 `isExcluded` 同口径）：
 * 忽略路径（精确）> 文件夹前缀 > 标签。命中即不当作待清理。
 */
export function isCleanupExcluded(path: string, tags: string[], cfg: CleanupExcludeCfg): boolean {
	for (const p of cfg.ignoredPaths ?? []) {
		if (p && p === path) return true;
	}
	for (const f of cfg.excludeFolders ?? []) {
		if (f && (path === f || path.startsWith(f + "/"))) return true;
	}
	if ((cfg.excludeTags ?? []).length) {
		const ex = new Set((cfg.excludeTags ?? []).map((t) => String(t).replace(/^#/, "").trim()).filter(Boolean));
		if (tags.some((t) => ex.has(String(t).replace(/^#/, "")))) return true;
	}
	return false;
}

export interface CleanupCandidate {
	path: string;
	size: number | undefined;
	words: number;
	/** 0 字节或无正文。 */
	empty: boolean;
	/** frontmatter 标了 待废弃 / 废弃 / 待删除 等（见 core/note-cleanup）。 */
	deprecated: boolean;
}

/**
 * 一篇笔记是否为「待清理」候选。已排除的返回 null；
 * 空文件或待废弃其一成立即入选（可同时成立，两枚徽标都给）。
 */
export function toCleanupCandidate(
	input: CleanupInput,
	cfg: CleanupExcludeCfg,
): CleanupCandidate | null {
	if (isCleanupExcluded(input.path, input.tags, cfg)) return null;
	const empty = isEmptyNote(input.size, input.words);
	const deprecated = isDeprecatedFrontmatter(input.frontmatter);
	if (!empty && !deprecated) return null;
	return {
		path: input.path,
		size: input.size,
		words: input.words,
		empty,
		deprecated,
	};
}

/** 重复文件簇的结构化最小描述（避免 cleanup-scan 反向依赖 duplicate-detect）。 */
export interface DupClusterLike {
	items: Array<{ path: string; ghost?: boolean }>;
}

/**
 * 把 `detectDuplicates` 的原始簇按「待清理」口径收敛：
 * - 含被忽略路径 / 命中排除范围的成员先摘掉；
 * - 摘掉后不足 2 份的整簇丢弃（已无意义）；
 * - 幽灵项（已删除笔记）一律视为忽略（垃圾站只管现存文件）。
 * 纯函数，便于单测。
 */
export function filterDupClusters(
	clusters: DupClusterLike[],
	ignored: Set<string>,
	exCfg: CleanupExcludeCfg,
): DupClusterLike[] {
	return clusters
		.map((c) => ({
			...c,
			items: c.items.filter(
				(it) =>
					!it.ghost &&
					!ignored.has(it.path) &&
					!isCleanupExcluded(it.path, [], exCfg),
			),
		}))
		.filter((c) => c.items.length >= 2);
}
