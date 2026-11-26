// 导航树是"父节点是空的/子夹展不开"这类问题的老现场，这里把建树与筛选口径锁死。
import {
	buildFolderTree,
	buildTagTree,
	filterNavTree,
	uniqueVaultPath,
	planBatchRename,
	type BatchRenameInput,
} from "../core/card-nav";
import type { CardItem } from "../core/card-source";

function item(over: Partial<CardItem> = {}): CardItem {
	return {
		path: "a.md",
		title: "a",
		folder: "",
		mtime: 0,
		ctime: 0,
		words: 0,
		readingStatus: "未读",
		read: false,
		startDate: "",
		planDate: "",
		overdue: false,
		incompletePct: -1,
		taskTotal: 0,
		taskOpen: 0,
		tags: [],
		props: {},
		refs: 0,
		usageCount: 0,
		usageLast: 0,
		usageToday: 0,
		...over,
	};
}

describe("buildFolderTree：文件夹树", () => {
	it("按路径分段建树，父节点带子节点", () => {
		const tree = buildFolderTree([
			item({ path: "1.md", folder: "A" }),
			item({ path: "2.md", folder: "A/B" }),
			item({ path: "3.md", folder: "A/B" }),
			item({ path: "4.md", folder: "C" }),
		]);
		expect(tree.map((n) => n.value)).toEqual(["A", "C"]);
		const a = tree[0];
		expect(a.label).toBe("A");
		expect(a.count).toBe(1); // 直属 1 篇（B 里的不算）
		expect(a.children.map((n) => n.value)).toEqual(["A/B"]);
		expect(a.children[0].count).toBe(2);
	});

	it("库根与非法路径不产生空白节点", () => {
		const tree = buildFolderTree([
			item({ path: "x.md", folder: "" }),
			item({ path: "y.md", folder: "/" }),
			item({ path: "z.md", folder: "B" }),
		]);
		expect(tree.map((n) => n.value)).toEqual(["B"]);
		expect(tree[0].label).toBe("B");
	});

	it("目录名重复但路径不同 → 两个独立节点，不合并", () => {
		const tree = buildFolderTree([
			item({ path: "1.md", folder: "A/X" }),
			item({ path: "2.md", folder: "B/X" }),
		]);
		expect(tree.map((n) => n.value)).toEqual(["A", "B"]);
		expect(tree[0].children[0].label).toBe("X");
		expect(tree[1].children[0].label).toBe("X");
	});

	it("空索引 → 空树", () => {
		expect(buildFolderTree([])).toEqual([]);
	});
});

describe("buildTagTree：标签树", () => {
	it("子标签补出父节点（父节点可以没有直属笔记）", () => {
		const tree = buildTagTree([item({ tags: ["项目/二期"] })]);
		expect(tree.map((n) => n.value)).toEqual(["项目"]);
		expect(tree[0].count).toBe(0);
		expect(tree[0].children.map((n) => n.value)).toEqual(["项目/二期"]);
		expect(tree[0].children[0].count).toBe(1);
	});

	it("同名前缀不同标签不互相吞", () => {
		const tree = buildTagTree([item({ tags: ["项目"] }), item({ tags: ["项目二期"] })]);
		expect(tree.map((n) => n.value)).toEqual(["项目", "项目二期"]);
	});
});

describe("uniqueVaultPath：重名加序号", () => {
	const taken = new Set(["A/笔记.md", "A/笔记 2.md"]);

	it("无冲突 → 原样路径", () => {
		expect(uniqueVaultPath((p) => taken.has(p), "A", "新笔记", ".md")).toBe("A/新笔记.md");
	});

	it("有冲突 → 依次加 2/3…（跳过已占用的序号）", () => {
		expect(uniqueVaultPath((p) => taken.has(p), "A", "笔记", ".md")).toBe("A/笔记 3.md");
	});

	it("库根（folder 为空）不带斜杠前缀", () => {
		expect(uniqueVaultPath(() => false, "", "笔记", ".md")).toBe("笔记.md");
	});

	it("批量改名场景：多个同名目标都能拿到不同路径", () => {
		const used = new Set<string>();
		const exists = (p: string): boolean => used.has(p);
		const p1 = uniqueVaultPath(exists, "A", "合并", ".md");
		used.add(p1); // 第一个落选了，第二个必须让位
		const p2 = uniqueVaultPath(exists, "A", "合并", ".md");
		expect(p1).toBe("A/合并.md");
		expect(p2).toBe("A/合并 2.md");
	});
});

describe("planBatchRename：批量改名计划", () => {
	const mk = (path: string): BatchRenameInput => {
		const slash = path.lastIndexOf("/");
		const dir = slash > 0 ? path.slice(0, slash) : "";
		const name = path.slice(slash + 1);
		const dot = name.lastIndexOf(".");
		return { path, base: dot > 0 ? name.slice(0, dot) : name, ext: dot > 0 ? name.slice(dot) : "" };
	};
	const none = (): boolean => false;

	it("加前缀 / 加后缀", () => {
		expect(planBatchRename([mk("A/读书.md")], "prefix", "已读-", "", none)).toEqual([
			{ from: "A/读书.md", to: "A/已读-读书.md" },
		]);
		expect(planBatchRename([mk("A/读书.md")], "suffix", "-2026", "", none)).toEqual([
			{ from: "A/读书.md", to: "A/读书-2026.md" },
		]);
	});

	it("查找替换只替换标题内的文字，保留扩展名与目录", () => {
		expect(planBatchRename([mk("A/B/旧标题-v2.md")], "replace", "旧标题", "新标题", none)).toEqual([
			{ from: "A/B/旧标题-v2.md", to: "A/B/新标题-v2.md" },
		]);
	});

	it("查找词为空 / 结果为空 / 与原值相同 → 跳过", () => {
		expect(planBatchRename([mk("A/x.md")], "replace", "", "y", none)).toEqual([]);
		expect(planBatchRename([mk("A/x.md")], "prefix", "", "", none)).toEqual([]);
		expect(planBatchRename([mk("A/x.md")], "replace", "x", "x", none)).toEqual([]);
	});

	it("含非法字符（/ : * ? 等）→ 跳过，不产生坏路径", () => {
		expect(planBatchRename([mk("A/x.md")], "prefix", "a/b:", "", none)).toEqual([]);
		expect(planBatchRename([mk("A/x.md")], "replace", "x", "y*z", none)).toEqual([]);
	});

	it("目标已存在或本批次内重复 → 自动加序号", () => {
		const used = new Set<string>();
		const exists = (p: string): boolean => used.has(p);
		const plan = planBatchRename(
			[mk("A/笔记.md"), mk("B/笔记.md"), mk("C/笔记.md")],
			"prefix",
			"合并-",
			"",
			exists,
		);
		expect(plan.map((s) => s.to)).toEqual(["A/合并-笔记.md", "B/合并-笔记.md", "C/合并-笔记.md"]);
		// 同一文件夹内两个同名：第一个也要避开已存在的，第二个接着往后排
		used.add("A/合并-笔记.md");
		const plan2 = planBatchRename([mk("A/笔记.md"), mk("A/笔记.md")], "prefix", "合并-", "", exists);
		expect(plan2[0].to).toBe("A/合并-笔记 2.md");
		expect(plan2[1].to).toBe("A/合并-笔记 3.md");
	});
});

describe("filterNavTree：导航筛选", () => {
	const tree = buildFolderTree([
		item({ path: "1.md", folder: "写作/小说" }),
		item({ path: "2.md", folder: "写作/散文" }),
		item({ path: "3.md", folder: "归档/2025" }),
	]);

	it("命中节点保留祖先链（否则看不出它在哪）", () => {
		const out = filterNavTree(tree, "小说");
		expect(out.map((n) => n.value)).toEqual(["写作"]);
		expect(out[0].children.map((n) => n.value)).toEqual(["写作/小说"]);
	});

	it("未命中的分支整支去掉", () => {
		const out = filterNavTree(tree, "2025");
		expect(out.map((n) => n.value)).toEqual(["归档"]);
		expect(out[0].children.map((n) => n.value)).toEqual(["归档/2025"]);
	});

	it("空查询原样返回（不复制，调用方可复用缓存）", () => {
		expect(filterNavTree(tree, "  ")).toBe(tree);
	});

	it("大小写不敏感", () => {
		const t = buildFolderTree([item({ folder: "Notes" })]);
		expect(filterNavTree(t, "notes").length).toBe(1);
	});
});
