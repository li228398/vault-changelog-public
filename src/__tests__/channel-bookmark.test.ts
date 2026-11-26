/**
 * 频道视图 · Obsidian 书签接入（2026-11-23）
 *
 * 只测纯逻辑：书签树摊平、派生频道、feed 口径（收藏顺序 + 排除表）。
 * Obsidian 运行时的两条读书签 API 都做了静默降级，不会挡住视图打开。
 */
import { collectBookmarkPaths, readBookmarkPaths } from "../core/bookmark-source";
import {
	buildFeed,
	channelSubtitle,
	deriveBookmarkChannel,
	type ChannelMute,
	type DocMeta,
} from "../core/channel-model";

function meta(path: string, mtime: number): DocMeta {
	return {
		path,
		ctime: 1,
		mtime,
		tags: [],
		status: "未读",
		rating: 0,
		progress: 0,
		idle: false,
		overdue: false,
	};
}

describe(" Obsidian 书签 → 频道", () => {
	it("摊平分组与子分组，只收 md 文件，保留用户顺序并去重", () => {
		const paths = collectBookmarkPaths([
			{ type: "file", path: "a.md", title: "A" },
			{
				type: "group",
				title: "收藏夹",
				items: [
					{ type: "file", path: "b.md" },
					{ type: "file", path: "a.md" },
					{ type: "folder", path: "目录" },
					{ type: "file", path: "note.pdf" },
					{ type: "group", children: [{ type: "file", path: "c.md" }] },
				],
			},
		]);
		expect(paths).toEqual(["a.md", "b.md", "c.md"]);
	});

	it("两条读书签的 API 都能用；缺失时静默返回空表", () => {
		const raw = [{ type: "file", path: "x.md" }];
		expect(
			readBookmarkPaths({ bookmarks: { getBookmarks: () => raw } }),
		).toEqual(["x.md"]);
		expect(
			readBookmarkPaths({
				internalPlugins: {
					plugins: { bookmarks: { instance: { getBookmarks: () => raw } } },
				},
			}),
		).toEqual(["x.md"]);
		expect(readBookmarkPaths({})).toEqual([]);
		expect(
			readBookmarkPaths({
				bookmarks: {
					getBookmarks: () => {
						throw new Error("API 未就绪");
					},
				},
				internalPlugins: { plugins: {} },
			}),
		).toEqual([]);
	});

	it("没有书签时不挂空频道；有书签时 id 固定、排序固定", () => {
		expect(deriveBookmarkChannel([])).toBeNull();
		const d = deriveBookmarkChannel(["b.md", "a.md"]);
		expect(d?.count).toBe(2);
		expect(d?.def).toMatchObject({
			id: "bookmark",
			name: "书签",
			source: "bookmark",
			sort: "bookmark",
			paths: ["b.md", "a.md"],
			chips: [],
		});
		expect(channelSubtitle(d!.def, 2)).toContain("Obsidian 书签");
	});

	it("feed 只含书签路径，且按书签顺序而不是修改时间", () => {
		const def = deriveBookmarkChannel(["c.md", "a.md", "b.md"])!.def;
		const metas = [
			meta("a.md", 300),
			meta("z.md", 999),
			meta("b.md", 100),
			meta("c.md", 200),
		];
		expect(buildFeed(metas, def, { nowMs: 1000 }).map((m) => m.path)).toEqual([
			"c.md",
			"a.md",
			"b.md",
		]);
	});

	it("「不再推荐」仍生效；被删掉的书签路径不会留在 feed 里", () => {
		const def = deriveBookmarkChannel(["a.md", "b.md"])!.def;
		const metas = [meta("a.md", 1), meta("b.md", 2)];
		const muted: Record<string, ChannelMute[]> = {
			bookmark: [{ path: "a.md", until: Date.now() + 86400000 }],
		};
		expect(buildFeed(metas, def, { muted: muted.bookmark }).map((m) => m.path)).toEqual([
			"b.md",
		]);
		// 书签快照失效（笔记已删）时 feed 不补位、不报错
		expect(buildFeed([meta("b.md", 2)], def).map((m) => m.path)).toEqual(["b.md"]);
	});
});
