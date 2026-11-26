import {
	starBlockIds,
	flattenBookmarks,
	parseWaypointLine,
	scanWaypoints,
	loadStarBlocks,
	loadHeadingBookmarks,
	pluginDir,
	type LinkReadAdapter,
	type StarBlockFilter,
	type HeadingBookmarkNode,
} from "../core/plugin-links";

/** 内存假 adapter：path → 内容。 */
function fakeAdapter(files: Record<string, unknown>): LinkReadAdapter & { listed: string[] } {
	const listed: string[] = [];
	const map = new Map<string, string>(Object.entries(files).map(([k, v]) => [k, JSON.stringify(v)]));
	return {
		listed,
		async read(path) {
			const v = map.get(path);
			if (v === undefined) throw new Error(`ENOENT ${path}`);
			return v;
		},
		async list(path) {
			listed.push(path);
			const prefix = path.endsWith("/") ? path : path + "/";
			return {
				files: [...map.keys()].filter((k) => k.startsWith(prefix)),
				folders: [],
			};
		},
		async exists(path) {
			return map.has(path);
		},
	};
}

describe("starBlockIds：只取 isStar 的块", () => {
	it("isStar=true 收入；isFavorite 不算星标", () => {
		const d: StarBlockFilter = {
			blocks: {
				a: { isStar: true },
				b: { isFavorite: true },
				c: { isStar: false },
				d: {},
			},
		};
		expect(starBlockIds(d)).toEqual(["a"]);
	});
	it("空/缺 blocks 不炸", () => {
		expect(starBlockIds({})).toEqual([]);
	});
});

describe("flattenBookmarks：收藏树摊平", () => {
	it("group 递归、bookmark 收条目；分组名进副标题", () => {
		const root: HeadingBookmarkNode = {
			type: "group",
			title: "根",
			children: [
				{ type: "bookmark", filePath: "a.md", title: "甲", line: 3 },
				{
					type: "group",
					title: "待读",
					children: [{ type: "bookmark", filePath: "b/c.md", displayName: "丙", line: 10, note: "备注" }],
				},
			],
		};
		const out = flattenBookmarks(root);
		expect(out.map((x) => x.path)).toEqual(["a.md", "b/c.md"]);
		expect(out[0]).toMatchObject({ title: "甲", line: 3, kind: "bookmark" });
		expect(out[1]).toMatchObject({ title: "丙", line: 10, excerpt: "备注", subtitle: "收藏于 待读" });
	});
	it("没有 filePath 的跳过；空树返回空", () => {
		expect(flattenBookmarks({ type: "bookmark" })).toEqual([]);
		expect(flattenBookmarks(null)).toEqual([]);
		expect(flattenBookmarks(undefined)).toEqual([]);
	});
});

describe("阅读路标行解析（复刻自大纲插件 reading-waypoint.ts）", () => {
	it("可见行：同年省略年份按 fallbackYear 补", () => {
		const p = parseWaypointLine("> 🧭 10-10 14:32 这段让我很受触动", 2026);
		expect(p?.text).toBe("这段让我很受触动");
		expect(new Date(p!.ts!).getFullYear()).toBe(2026);
		expect(new Date(p!.ts!).getMonth()).toBe(9);
		expect(new Date(p!.ts!).getDate()).toBe(10);
	});
	it("隐藏行：%%hw:YYYY-MM-DD HH:mm 话%%", () => {
		const p = parseWaypointLine("%%hw:2025-12-31 23:59 跨年补年份%%");
		expect(p?.text).toBe("跨年补年份");
		expect(new Date(p!.ts!).getFullYear()).toBe(2025);
	});
	it("普通行 / 缺前缀不是路标", () => {
		expect(parseWaypointLine("普通一行")).toBeNull();
		expect(parseWaypointLine("> 普通引用")).toBeNull();
		expect(parseWaypointLine("%%hw: 少了结尾%%x")).toBeNull();
	});
	it("只有时间戳没有话 → text 空串", () => {
		const p = parseWaypointLine("> 🧭 10-10 14:32");
		expect(p?.text).toBe("");
	});
	it("scanWaypoints 按行号升序收集", () => {
		const wps = scanWaypoints(["正文", "> 🧭 10-10 14:32 甲", "更多", "%%hw:2026-01-02 08:00 乙%%"], "x.md", 2026);
		expect(wps.map((w) => w.line)).toEqual([1, 3]);
		expect(wps.map((w) => w.text)).toEqual(["甲", "乙"]);
	});
});

describe("loadStarBlocks：dynamic-data + block 详情合体", () => {
	it("只收 isStar 且能定位到文件的块；新版分片优先", async () => {
		const dir = "/v/.obsidian/plugins/obsidian-highlight-blocks";
		const adapter = fakeAdapter({
			[`${dir}/dynamic-data.json`]: { blocks: { s1: { isStar: true }, s2: { isStar: true }, s3: {} } },
			[`${dir}/blocks-cache.json`]: {
				blocks: {
					s1: { filePath: "笔记/甲.md", lineNumber: 4, title: "旧版标题", content: "第一行\n第二行" },
					s2: { filePath: "笔记/乙.md" },
				},
			},
			[`${dir}/block-store/f_x.json`]: {
				blocks: { s1: { filePath: "笔记/甲.md", lineNumber: 7, title: "新版标题", content: "新版正文" } },
			},
		});
		const out = await loadStarBlocks(adapter, "/v/.obsidian");
		expect(out.length).toBe(2);
		const s1 = out.find((x) => x.path === "笔记/甲.md")!;
		expect(s1.line).toBe(7); // 新版分片覆盖旧版
		expect(s1.title).toBe("新版标题");
		expect(s1.excerpt).toBe("新版正文");
		expect(s1.kind).toBe("star");
		expect(out.find((x) => x.path === "笔记/乙.md")!.line).toBe(-1);
	});
	it("星标为空 / 文件读不到 → 空数组，不抛", async () => {
		const adapter = fakeAdapter({});
		expect(await loadStarBlocks(adapter, "/v/.obsidian")).toEqual([]);
		const dir = "/v/.obsidian/plugins/obsidian-highlight-blocks";
		const adapter2 = fakeAdapter({
			[`${dir}/dynamic-data.json`]: { blocks: { s1: { isStar: true } } },
			[`${dir}/blocks-cache.json`]: { blocks: { s1: { filePath: "x.md" } } },
		});
		expect((await loadStarBlocks(adapter2, "/v/.obsidian")).length).toBe(1);
	});
});

describe("loadHeadingBookmarks：收藏树装载", () => {
	it("读 heading-bookmarks.json 的 root 树", async () => {
		const dir = "/v/.obsidian/plugins/heading-duplicate-detector";
		const adapter = fakeAdapter({
			[`${dir}/heading-bookmarks.json`]: {
				version: 1,
				root: {
					type: "group",
					children: [
						{ type: "bookmark", filePath: "a.md", title: "甲", line: 1 },
						{
							type: "group",
							title: "组",
							children: [{ type: "bookmark", filePath: "b.md", title: "乙", line: 2 }],
						},
					],
				},
			},
		});
		const out = await loadHeadingBookmarks(adapter, "/v/.obsidian");
		expect(out.map((x) => x.path)).toEqual(["a.md", "b.md"]);
		expect(out[1].subtitle).toBe("收藏于 组");
	});
	it("文件不存在 → 空数组", async () => {
		expect(await loadHeadingBookmarks(fakeAdapter({}), "/v/.obsidian")).toEqual([]);
	});
});

describe("pluginDir：目录解析", () => {
	it("有 manifest.dir 就用它（去尾斜杠）；否则退默认路径", () => {
		expect(pluginDir({ vault: { configDir: ".obsidian" } }, "x")).toBe(".obsidian/plugins/x");
		expect(
			pluginDir({ vault: { configDir: ".obsidian" }, plugins: { manifests: { x: { dir: "/a/b/" } } } }, "x"),
		).toBe("/a/b");
	});
});
