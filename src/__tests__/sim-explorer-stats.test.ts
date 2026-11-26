import {
	aggregateFolders,
	buildFileRecords,
	buildFolderPaths,
	formatDay,
	formatWords,
	isFolderAllRead,
	readTier,
	type FileRecord,
} from "../core/explorer-stats";

describe("explorer-stats 聚合与字数格式", () => {
	const files: FileRecord[] = [
		{ path: "a.md", parent: "", words: 100, links: 3, read: true, created: 1000, mtime: 5000 },
		{ path: "sub/b.md", parent: "sub", words: 50, links: 0, read: false, created: 2000, mtime: 9000 },
		{ path: "sub/c.md", parent: "sub", words: 20, links: 2, read: true, created: 3000, mtime: 7000 },
		{ path: "sub/deep/d.md", parent: "sub/deep", words: 5, links: 1, read: false, created: 4000, mtime: 3000 },
	];
	const folders = ["", "sub", "sub/deep"];

	it("库根递归汇总全部文件/字数/链接/已读", () => {
		const m = aggregateFolders(files, folders);
		const root = m.get("")!;
		expect(root.files).toBe(4);
		expect(root.words).toBe(175);
		expect(root.links).toBe(6);
		expect(root.read).toBe(2);
		expect(root.subfolders).toBe(1); // 直接子文件夹只有 sub
		expect(root.latest).toBe(9000); // 递归取最大 mtime
	});

	it("readTier：五档映射（0 文件/0% → 0；向上取整封顶 5）", () => {
		expect(readTier(0, 0)).toBe(0);
		expect(readTier(0, 7)).toBe(0);
		expect(readTier(1, 7)).toBe(1); // ceil(0.71)=1? 0.142*5=0.71 → 1
		expect(readTier(2, 7)).toBe(2); // 0.285*5=1.43 → 2
		expect(readTier(4, 7)).toBe(3); // 0.571*5=2.86 → 3
		expect(readTier(6, 7)).toBe(5); // 0.857*5=4.29 → 5
		expect(readTier(7, 7)).toBe(5);
	});

	it("formatDay：当年省年份、跨年带全年份", () => {
		const thisYear = new Date().getFullYear();
		expect(formatDay(new Date(thisYear, 9, 8).getTime())).toBe("10月8日");
		expect(formatDay(new Date(2025, 11, 3).getTime())).toBe(
			thisYear === 2025 ? "12月3日" : "2025年12月3日",
		);
	});

	it("子文件夹递归汇总 + 直接子文件夹数", () => {
		const m = aggregateFolders(files, folders);
		const sub = m.get("sub")!;
		expect(sub.files).toBe(3);
		expect(sub.words).toBe(75);
		expect(sub.read).toBe(1);
		expect(sub.subfolders).toBe(1); // deep
	});

	it("空文件夹自动补全且统计为 0", () => {
		const m = aggregateFolders(files, [""]); // 没显式给 sub
		expect(m.has("sub")).toBe(true);
		expect(m.get("sub")!.files).toBe(3);
	});

	it('buildFolderPaths：库根 "" 必须在内（回归：new Set("") 是空集，种子会丢）', () => {
		const fakeApp: any = {
			vault: {
				getFiles: () => [
					{ extension: "md", path: "sub/a.md", parent: { path: "sub" } },
					{ extension: "md", path: "top.md", parent: { path: "" } },
				],
				getAllLoadedFiles: () => [],
			},
		};
		const paths = buildFolderPaths(fakeApp);
		expect(paths).toContain("");
		expect(paths).toContain("sub");
	});

	it("formatWords：完整 / 缩写（小数点后两位、不足一万显原值）", () => {
		expect(formatWords(1239478, "full")).toBe("1,239,478");
		expect(formatWords(10239500, "short")).toBe("1023.95w");
		expect(formatWords(1350, "short")).toBe("1350");
		expect(formatWords(0, "short")).toBe("0");
	});

	it("buildFileRecords：只收 md、取字数/链接/已读/时间（缺 stat 不炸）", () => {
		const fakeApp: any = {
			vault: {
				getFiles: () => [
					{ extension: "md", path: "x.md", parent: { path: "" }, stat: { ctime: 111, mtime: 222 } },
					{ extension: "md", path: "nostat.md", parent: { path: "" } },
					{ extension: "canvas", path: "y.canvas", parent: { path: "" } },
				],
			},
			metadataCache: {
				getFileCache: (f: any) =>
					f.path === "x.md"
						? { links: [{ original: "[[a]]" }, { original: "[[b]]" }], frontmatter: { 阅读状态: "已读" } }
						: {},
			},
		};
		const recs = buildFileRecords(fakeApp, new Map([["x.md", 42]]));
		expect(recs).toHaveLength(2);
		expect(recs[0]).toMatchObject({
			path: "x.md",
			words: 42,
			links: 2,
			read: true,
			created: 111,
			mtime: 222,
		});
		expect(recs[1]).toMatchObject({ path: "nostat.md", created: 0, mtime: 0 });
	});

	it("isFolderAllRead：有文件且全部已读才为真；空文件夹不算", () => {
		expect(isFolderAllRead({ files: 3, read: 3 })).toBe(true);
		expect(isFolderAllRead({ files: 3, read: 2 })).toBe(false);
		expect(isFolderAllRead({ files: 0, read: 0 })).toBe(false); // 空目录不亮
	});
});
