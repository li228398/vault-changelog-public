/**
 * 书架工作范围：按设置的 include / exclude 文件夹裁剪笔记集合。
 *
 * 设计要点（2026-09-19）：
 *  - 书架视图的「整理进度 / 阅读完成度 / 每月已读」全部由 classify() 派生，
 *    而 classify 的输入就是这一份裁剪后的文件集，故只需在边界处裁剪一次，
 *    书架与全部统计即同步生效（不会像工具栏临时筛选那样只改显示、不动统计）。
 *  - 全局永远忽略 .obsidian / .trash / .repo-dashboard（即使被 include 也排除）。
 *  - include 优先级高于 exclude：白名单内又命中 exclude 的仍保留
 *    （典型用法：include 大目录、exclude 它的临时子目录）。
 *  - 纯函数、零 Obsidian 依赖，便于单测。
 */

/** 全局永远忽略的文件夹（相对 vault 根），即使被 include 也排除。 */
export const GLOBAL_IGNORE_FOLDERS = [".obsidian", ".trash", ".repo-dashboard"];

export interface BookshelfScopeInput {
	includeFolders: string[];
	excludeFolders: string[];
}

/** 路径是否落在某文件夹（含其子路径）下；空文件夹名视为不匹配。 */
function pathUnderFolder(path: string, folder: string): boolean {
	const f = folder.replace(/^\.\//, "").replace(/\/+$/, "");
	if (!f) return false;
	return path === f || path.startsWith(f + "/");
}

/**
 * 判断某路径是否落在书架范围内。
 * @param scope 缺省时等同于空范围（整库计入），便于旧数据 / 测试 mock 缺失该字段时不崩溃。
 * @param globalIgnore 默认全局忽略列表；传空数组可关闭全局忽略（测试用）。
 */
export function inBookshelfScope(
	path: string,
	scope: BookshelfScopeInput = { includeFolders: [], excludeFolders: [] },
	globalIgnore: string[] = GLOBAL_IGNORE_FOLDERS,
): boolean {
	if (globalIgnore.some((g) => pathUnderFolder(path, g))) return false;
	const inc = scope.includeFolders ?? [];
	const exc = scope.excludeFolders ?? [];
	// 白名单：非空时仅保留命中 include 的（含子路径）；空 = 不限。
	const inInc = inc.length === 0 || inc.some((i) => pathUnderFolder(path, i));
	if (!inInc) return false;
	// 黑名单：命中即排除，但 include 优先级更高 —— 白名单内再命中 exclude 仍保留。
	if (exc.some((e) => pathUnderFolder(path, e)) && inc.length === 0) return false;
	return true;
}

/**
 * 按书架范围裁剪文件集。泛型约束只要含 `path` 字段即可，
 * 既可用于真实 TFile，也可在测试里用裸对象。
 */
export function applyBookshelfScope<T extends { path: string }>(
	files: T[],
	scope: BookshelfScopeInput = { includeFolders: [], excludeFolders: [] },
	globalIgnore: string[] = GLOBAL_IGNORE_FOLDERS,
): T[] {
	return files.filter((f) => inBookshelfScope(f.path, scope, globalIgnore));
}
