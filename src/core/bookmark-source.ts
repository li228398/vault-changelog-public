// 频道视图 · Obsidian 原生书签接入（2026-11-23）
// ------------------------------------------------------------------
// 只读**书签列表**，不写、不改 Obsidian 自己的书签数据（那是用户的收藏权威源）。
// Obsidian 两代 API 都可能有：新版 app.bookmarks.getBookmarks()，
// 老版 internalPlugins 里的 bookmarks 核心插件实例。两条路都试，缺一条就静默降级。

import { swallow } from "./swallow";

export interface RawBookmark {
	type?: string;
	path?: string;
	title?: string;
	items?: readonly RawBookmark[] | null;
	children?: readonly RawBookmark[] | null;
}

/**
 * 把书签树摊平成有序的 md 路径表（保留用户排序，重复项只留第一次）。
 * 只收 `type === "file"`：文件夹 / 分组 / 搜索型书签不是 md 笔记，不进频道。
 */
export function collectBookmarkPaths(raw: unknown): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const walk = (items: unknown): void => {
		if (!Array.isArray(items)) return;
		for (const node of items) {
			if (!node || typeof node !== "object") continue;
			const b = node as RawBookmark;
			if (b.type === "file" && typeof b.path === "string" && /\.md$/i.test(b.path)) {
				if (!seen.has(b.path)) {
					seen.add(b.path);
					out.push(b.path);
				}
			}
			walk(b.items);
			walk(b.children);
		}
	};
	walk(raw);
	return out;
}

/** 从 Obsidian 运行时读书签路径；任何 API 缺失或异常都返回空表（不能挡住频道视图打开）。 */
export function readBookmarkPaths(app: unknown): string[] {
	const a = app as {
		bookmarks?: { getBookmarks?: () => unknown };
		internalPlugins?: {
			plugins?: Record<string, { instance?: { getBookmarks?: () => unknown } }>;
			getPluginById?: (id: string) => { instance?: { getBookmarks?: () => unknown } } | null;
		};
	} | null;
	try {
		const direct = a?.bookmarks?.getBookmarks?.();
		if (direct !== undefined) return collectBookmarkPaths(direct);
	} catch (e) {
		// 新版 API 在部分版本里存在但不完整 → 记一笔再走老版
		swallow("core/bookmark-source:direct-api", e);
	}
	try {
		const inst =
			a?.internalPlugins?.plugins?.bookmarks?.instance ??
			a?.internalPlugins?.getPluginById?.("bookmarks")?.instance;
		return collectBookmarkPaths(inst?.getBookmarks?.());
	} catch (e) {
		swallow("core/bookmark-source:internal-plugin", e);
		return [];
	}
}
