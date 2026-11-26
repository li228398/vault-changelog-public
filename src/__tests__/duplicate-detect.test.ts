import { detectDuplicates, summarizeDuplicates, mergeClusterContent } from "../duplicate-detect";

// 最小 mock：App.vault 提供文件列表与内容读取。
function makeApp(files: { path: string; content: string; mtime?: number }[]) {
	const map = new Map(files.map((f) => [f.path, f]));
	// 注意：getMarkdownFiles 返回的对象需要 path / stat.mtime 字段
	const mdFiles = files.map((f) => ({
		path: f.path,
		stat: { mtime: f.mtime ?? 0 },
	}));
	return {
		vault: {
			getMarkdownFiles: () => mdFiles,
			adapter: {
				read: async (p: string) => {
					const f = map.get(p);
					if (!f) throw new Error("not found " + p);
					return f.content;
				},
			},
		},
	} as any;
}

describe("detectDuplicates", () => {
	it("内容完全一致的笔记聚为精确重复组", async () => {
		const app = makeApp([
			{ path: "a/note-a.md", content: "# 标题\n正文内容第一行\n第二行" },
			{ path: "b/note-b.md", content: "# 标题\n正文内容第一行\n第二行" },
			{ path: "c/unique.md", content: "# 唯一\n这条不会重复" },
		]);
		const clusters = await detectDuplicates(app);
		expect(clusters).toHaveLength(1);
		expect(clusters[0].exact).toBe(true);
		expect(clusters[0].items).toHaveLength(2);
	});

	it("仅 frontmatter / 空白差异仍判为精确重复", async () => {
		const app = makeApp([
			{
				path: "x/one.md",
				content:
					"---\ntitle: 甲\n---\n\n# 共同的\n内容一致\n\n\n",
			},
			{
				path: "y/two.md",
				content: "# 共同的\n内容一致\n",
			},
		]);
		const clusters = await detectDuplicates(app);
		expect(clusters).toHaveLength(1);
		expect(clusters[0].exact).toBe(true);
		expect(clusters[0].items).toHaveLength(2);
	});

	it("近似重复（高度相似、仅个别词差异）在开启时聚为 approx 组", async () => {
		const base = ["# 报告", "第一节内容", "第二节内容", "小结"].join("\n");
		const near = [
			"# 报告",
			"第一节内容",
			"第二节正文",
			"小结",
		].join("\n");
		const app = makeApp([
			{ path: "p/base.md", content: base },
			{ path: "q/near.md", content: near },
		]);
		const clusters = await detectDuplicates(app, {
			includeApproximate: true,
			similarityThreshold: 0.9,
		});
		expect(clusters.some((c) => c.exact === false)).toBe(true);
		const approx = clusters.find((c) => c.exact === false)!;
		expect(approx.items).toHaveLength(2);
		expect(approx.similarity!).toBeGreaterThanOrEqual(0.9);
	});

	it("关闭近似检测时，仅行级相似的非完全一致文件不进组", async () => {
		const base = ["# 报告", "第一节内容", "第二节内容", "小结"].join("\n");
		const near = [
			"# 报告",
			"第一节内容",
			"第二节内容（略有不同）",
			"小结",
		].join("\n");
		const app = makeApp([
			{ path: "p/base.md", content: base },
			{ path: "q/near.md", content: near },
		]);
		const clusters = await detectDuplicates(app, {
			includeApproximate: false,
		});
		expect(clusters).toHaveLength(0);
	});

	it("restrictFolders 仅扫描指定文件夹", async () => {
		const app = makeApp([
			{ path: "keep/dup1.md", content: "重复内容文本" },
			{ path: "keep/dup2.md", content: "重复内容文本" },
			{ path: "skip/dup3.md", content: "重复内容文本" }, // 应被排除，不构成组
		]);
		const clusters = await detectDuplicates(app, {
			restrictFolders: ["keep"],
		});
		expect(clusters).toHaveLength(1);
		expect(clusters[0].items.every((i) => i.path.startsWith("keep/"))).toBe(
			true,
		);
	});

	it("读取失败的文件被跳过，不阻塞整体", async () => {
		const app = makeApp([
			{ path: "ok/same1.md", content: "共同文本" },
			{ path: "ok/same2.md", content: "共同文本" },
		]);
		// 追加一个读取会抛错的文件
		const mdFiles = (app.vault.getMarkdownFiles as any)().concat([
			{ path: "bad/broken.md", stat: { mtime: 0 } },
		]);
		app.vault.getMarkdownFiles = () => mdFiles;
		const clusters = await detectDuplicates(app);
		expect(clusters).toHaveLength(1);
		expect(clusters[0].items).toHaveLength(2);
	});

	it("排序：组大小大的在前", async () => {
		const app = makeApp([
			{ path: "g1/a.md", content: "组一内容" },
			{ path: "g1/b.md", content: "组一内容" },
			{ path: "g1/c.md", content: "组一内容" },
			{ path: "g2/d.md", content: "组二内容" },
			{ path: "g2/e.md", content: "组二内容" },
		]);
		const clusters = await detectDuplicates(app);
		expect(clusters[0].items.length).toBe(3);
		expect(clusters[1].items.length).toBe(2);
	});
});

describe("summarizeDuplicates", () => {
	it("统计组数、文件数、可节省字数（保留首份）", () => {
		const clusters = [
			{
				hash: "h1",
				exact: true,
				items: [
					{ path: "a.md", words: 100, lines: 5, mtime: 1 },
					{ path: "b.md", words: 100, lines: 5, mtime: 2 },
				],
			},
			{
				hash: "h2",
				exact: false,
				similarity: 0.95,
				items: [
					{ path: "c.md", words: 50, lines: 3, mtime: 3 },
					{ path: "d.md", words: 50, lines: 3, mtime: 4 },
					{ path: "e.md", words: 50, lines: 3, mtime: 5 },
				],
			},
		] as any;
		const s = summarizeDuplicates(clusters);
		expect(s.groups).toBe(2);
		expect(s.files).toBe(5);
		expect(s.wastedWords).toBe(100 + 50 + 50); // 每组除首份外
		expect(s.exactGroups).toBe(1);
		expect(s.approxGroups).toBe(1);
	});
});

describe("mergeClusterContent", () => {
	const contents: Record<string, string> = {
		"keep.md": "标题\n共同段\n独有A",
		"dup1.md": "标题\n共同段\n独有B",
		"dup2.md": "标题\n共同段\n独有A", // 与 keep 的独有A 重复，合并后应不重复追加
	};

	it("keep-only 直接返回保留份内容", () => {
		const r = mergeClusterContent(contents, Object.keys(contents), "keep.md", "keep-only");
		expect(r).toBe("标题\n共同段\n独有A");
	});

	it("merge-to-keep 把冗余份独有行追加并标记来源，跳过与保留份相同的行", () => {
		const r = mergeClusterContent(contents, Object.keys(contents), "keep.md", "merge-to-keep");
		expect(r).toContain("标题\n共同段\n独有A"); // 保留份基底
		expect(r).toContain("> 来自 dup1.md"); // dup1 独有B 被追加并标记
		expect(r).toContain("独有B");
		expect(r).not.toContain("> 来自 dup2.md"); // dup2 的独有A 与 keep 相同，不追加
	});

	it("单文件或仅保留份时不报错，返回保留份", () => {
		const r = mergeClusterContent({ "a.md": "x" }, ["a.md"], "a.md", "merge-to-keep");
		expect(r).toBe("x");
	});

	it("paths 含保留份+1 冗余份（共 2 份）时仍合并冗余独有行（不触发 length<=1 短路）", () => {
		// 收件箱去重场景：2 成员近似簇须把冗余独有行并回保留份，故调用方传全部成员
		const r = mergeClusterContent(
			{ "keep.md": "共同\nA", "red.md": "共同\nB" },
			["keep.md", "red.md"],
			"keep.md",
			"merge-to-keep",
		);
		expect(r).toContain("A");
		expect(r).toContain("> 来自 red.md");
		expect(r).toContain("B");
	});

	it("多份冗余之间的相同行只追加一次", () => {
		const r = mergeClusterContent(
			{ "keep.md": "共同", "d1.md": "共同\n共享行", "d2.md": "共同\n共享行" },
			["keep.md", "d1.md", "d2.md"],
			"keep.md",
			"merge-to-keep",
		);
		expect(r.split("共享行").length - 1).toBe(1);
	});
});
