/**
 * @jest-environment jsdom
 */

/**
 * 标签树「聚焦当前文件」模式 · 渲染契约
 * ------------------------------------------------------------------
 * 只测渲染层：用 Object.create(prototype) 绕过 ItemView 构造，直接注入
 * renderFocusBody / renderFocusHint 所需字段（fileTagsCache / fullToNode / app / plugin），
 * 不走全库扫描与后端取数。
 *
 * 覆盖：
 *   ① 当前笔记的每个标签各一节，节内列出「同标签的其它笔记」，且**不含自己**
 *   ② 只有自己的标签 → 「仅此一篇」
 *   ③ 规模护栏：单标签 >20 篇时先渲染 20 条 + 「展开全部 N 篇」，展开后全出
 *   ④ 锁定：pinnedPath 优先于活动文件，说明条显示「已锁定」；未锁定显示「跟随当前笔记」
 *   ⑤ 无打开笔记 / 无标签 → 引导文案，而非空白
 *
 * 注：mock 文件必须 Object.setPrototypeOf(f, TFile.prototype)，否则 `instanceof TFile`
 * 分支不执行（点击打开、状态胶囊等），断言会假绿。
 */

import { TFile } from "obsidian";
import { polyfillDom } from "./_sim-dom";
import { TagTreeView } from "../views/tag-tree-view";

polyfillDom();

function mkFile(p: string): any {
	const f: any = {
		path: p,
		name: p.split("/").pop(),
		basename: (p.split("/").pop() ?? "").replace(/\.md$/, ""),
		extension: "md",
		stat: { mtime: 0, ctime: 0, size: 0 }, // 局部关系用 mtime 作排序兜底
	};
	Object.setPrototypeOf(f, TFile.prototype);
	return f;
}

function mkHit(p: string): any {
	return {
		path: p,
		basename: p.replace(/^.*\//, "").replace(/\.md$/, ""),
		words: 100,
		net: 5,
	};
}

function mkView(
	curPath: string | null,
	tagsOfCur: string[],
	nodes: Map<string, any>,
	opts: { pinned?: string | null } = {},
): any {
	const v = Object.create(TagTreeView.prototype) as any;
	const files: Record<string, any> = {};
	for (const [, node] of nodes) for (const h of node.files) files[h.path] = mkFile(h.path);
	if (curPath) files[curPath] = mkFile(curPath);
	if (opts.pinned) files[opts.pinned] = mkFile(opts.pinned);
	v.app = {
		vault: { getAbstractFileByPath: (p: string) => files[p] ?? null },
		workspace: { getActiveFile: () => (curPath ? files[curPath] ?? null : null) },
		metadataCache: { getFileCache: () => ({ frontmatter: {} }), resolvedLinks: {} },
	};
	// showTagSiblings=true：本套用例守的是旧「每个标签一节」行为（规格 §7.3 方案 A），
	// P1 后它默认关，这里显式打开以证明旧行为没坏，只是不再默认。
	v.plugin = { settings: { tagTreeRowSeparator: false, tagTreeOtherTags: "3", showTagSiblings: true, kmTagRoots: [] } };
	v.focusMode = true;
	v.pinnedPath = opts.pinned ?? null;
	v.expandedFocus = new Set<string>();
	v.collapsedFocus = new Set<string>();
	v.fileTagsCache = new Map<string, string[]>();
	if (curPath) v.fileTagsCache.set(curPath, tagsOfCur);
	v.fullToNode = nodes;
	v.rootEl = document.createElement("div");
	return v;
}

const texts = (root: HTMLElement, sel: string): string[] =>
	Array.from(root.querySelectorAll(sel)).map((e) => (e as HTMLElement).textContent ?? "");

describe("标签树 · 聚焦当前文件模式", () => {
	it("每个标签一节：列出同标签的其它笔记，且不含当前笔记自己", () => {
		const cur = "notes/current.md";
		const nodes = new Map<string, any>([
			["读书/技术", { full: "读书/技术", files: [mkHit(cur), mkHit("notes/a.md"), mkHit("notes/b.md")] }],
			["项目/A", { full: "项目/A", files: [mkHit(cur)] }],
		]);
		const v = mkView(cur, ["读书/技术", "项目/A"], nodes);
		const root = document.createElement("div");
		v.renderFocusBody(root, "");

		expect(root.querySelectorAll(".vc-tag-focus-row").length).toBe(2);
		// 节标题 = 标签名（按当前笔记的标签顺序）
		expect(texts(root, ".vc-tag-focus-row .vc-tag-name")).toEqual(["#读书/技术", "#项目/A"]);
		// 计数：读书/技术 除自己外 2 篇；项目/A 仅自己 → 0
		expect(texts(root, ".vc-tag-focus-row .vc-tag-count")).toEqual(["2", "0"]);
		// 关键：渲染出的文件行不含当前笔记
		expect(texts(root, ".vc-tag-file-title")).toEqual(["a", "b"]);
		expect(texts(root, ".vc-tag-file-title")).not.toContain("current");
		// 只有自己的标签给「仅此一篇」
		expect(root.textContent ?? "").toContain("仅此一篇");
		expect(root.querySelector(".vc-tag-focus-only")).toBeTruthy();
		// 空/弱提示**绝不能**用加载样式，否则会被误读成「加载中 / 加载失败」
		expect(root.querySelector(".vc-tag-loading")).toBeNull();
	});

	it("单标签超过 20 篇：先渲染 20 条 + 「展开全部 N 篇」，展开后全出", () => {
		const cur = "notes/current.md";
		const many = [mkHit(cur), ...Array.from({ length: 25 }, (_, i) => mkHit(`notes/f${i}.md`))];
		const nodes = new Map<string, any>([["大标签", { full: "大标签", files: many }]]);
		const v = mkView(cur, ["大标签"], nodes);

		const root = document.createElement("div");
		v.renderFocusBody(root, "");
		expect(root.querySelectorAll(".vc-tag-file").length).toBe(20);
		expect((root.querySelector(".vc-tag-focus-more") as HTMLElement).textContent).toBe(
			"展开全部 25 篇",
		);

		v.expandedFocus.add("大标签");
		const root2 = document.createElement("div");
		v.renderFocusBody(root2, "");
		expect(root2.querySelectorAll(".vc-tag-file").length).toBe(25);
	});

	it("锁定：以锁定笔记为准（优先于活动文件），说明条显示「已锁定」", () => {
		const cur = "notes/current.md";
		const pinned = "notes/pinned.md";
		const nodes = new Map<string, any>([
			["标签X", { full: "标签X", files: [mkHit(pinned), mkHit("notes/c.md")] }],
		]);
		const v = mkView(cur, ["标签X"], nodes, { pinned });
		expect((v.focusTargetFile() as any).path).toBe(pinned);
		const root = document.createElement("div");
		v.renderFocusHint(root);
		expect(root.textContent ?? "").toContain("已锁定");
	});

	it("跟随：未锁定时目标 = 当前活动笔记，说明条显示「跟随当前笔记」", () => {
		const cur = "notes/current.md";
		const nodes = new Map<string, any>([
			["标签X", { full: "标签X", files: [mkHit(cur), mkHit("notes/c.md")] }],
		]);
		const v = mkView(cur, ["标签X"], nodes);
		expect((v.focusTargetFile() as any).path).toBe(cur);
		const root = document.createElement("div");
		v.renderFocusHint(root);
		expect(root.textContent ?? "").toContain("跟随当前笔记");
	});

	it("每节可折叠：点击整行收起/展开，状态记入 collapsedFocus", () => {
		const cur = "notes/current.md";
		const nodes = new Map<string, any>([
			["标签X", { full: "标签X", files: [mkHit(cur), mkHit("notes/a.md")] }],
		]);
		const v = mkView(cur, ["标签X"], nodes);
		const root = document.createElement("div");
		v.renderFocusBody(root, "");

		const row = root.querySelector(".vc-tag-focus-row") as HTMLElement;
		const files = row.querySelector(".vc-tag-files") as HTMLElement;
		const toggle = row.querySelector(".vc-tag-toggle") as HTMLElement;
		expect(toggle).toBeTruthy(); // 必须有折叠箭头，否则「聚焦后不能折叠」
		expect(files.style.display).toBe(""); // 默认展开

		row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(files.style.display).toBe("none");
		expect(v.collapsedFocus.has("focus:标签X")).toBe(true);

		row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(files.style.display).toBe("");
		expect(v.collapsedFocus.has("focus:标签X")).toBe(false);
	});

	it("折叠状态跨重渲染保留（收起后重新渲染仍是收起的）", () => {
		const cur = "notes/current.md";
		const nodes = new Map<string, any>([
			["标签X", { full: "标签X", files: [mkHit(cur), mkHit("notes/a.md")] }],
		]);
		const v = mkView(cur, ["标签X"], nodes);
		v.collapsedFocus.add("focus:标签X");
		const root = document.createElement("div");
		v.renderFocusBody(root, "");
		expect((root.querySelector(".vc-tag-files") as HTMLElement).style.display).toBe("none");
		// key 带 focus: 前缀，与树模式的折叠状态互不干扰
		expect(v.collapsedFocus.has("标签X")).toBe(false);
	});

	it("无打开笔记 / 当前笔记无标签 → .vc-empty 引导卡片，而非空白或加载态", () => {
		const v = mkView(null, [], new Map());
		const root = document.createElement("div");
		v.renderFocusBody(root, "");
		expect(root.textContent ?? "").toContain("打开一篇笔记");
		// 必须是空态卡片（🪨 占位 + 居中引导），不能是 .vc-tag-loading（加载样式 → 误读成出错）
		expect(root.querySelector(".vc-empty-state")).toBeTruthy();
		expect(root.querySelector(".vc-tag-loading")).toBeNull();

		const v2 = mkView("notes/notag.md", [], new Map());
		const root2 = document.createElement("div");
		v2.renderFocusBody(root2, "");
		expect(root2.textContent ?? "").toContain("还没有标签");
		expect(root2.querySelector(".vc-empty-state")).toBeTruthy();
		expect(root2.querySelector(".vc-tag-loading")).toBeNull();
	});

	it("聚焦分组：直接点箭头本身也能折叠（出链 / 同领域），不只是点标题", async () => {
		const v = mkView(null, [], new Map());
		v.expandedRel = new Set<string>();
		v.collapsed = new Set<string>();
		v.expandedBig = new Set<string>();
		const rel = document.createElement("div");
		await (v as any).renderRelSection(
			rel,
			"出链",
			"arrow-up-right",
			[{ path: "笔记/A.md", depth: 1, via: "out", altPaths: 0, children: [], truncated: 0 }],
			0,
			"提示",
			"",
		);
		const relToggle = rel.querySelector(".vc-tag-row > .vc-tag-toggle") as HTMLElement;
		const relWrap = rel.querySelector(".vc-rel-files") as HTMLElement;
		expect(relToggle).toBeTruthy();
		expect(relWrap.style.display).toBe("");
		relToggle.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(relWrap.style.display).toBe("none");
		expect(v.collapsedFocus.has("focus:@rel:出链")).toBe(true);
		relToggle.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(relWrap.style.display).toBe("");

		const nb = document.createElement("div");
		await (v as any).renderNeighborSection(
			nb,
			"同领域",
			"layers",
			[{ path: "笔记/B.md", via: "domain", vias: ["domain"], score: 1, evidence: ["同领域"] }],
			0,
			"提示",
			"",
		);
		const nbToggle = nb.querySelector(".vc-tag-row > .vc-tag-toggle") as HTMLElement;
		const nbWrap = nb.querySelector(".vc-rel-files") as HTMLElement;
		expect(nbToggle).toBeTruthy();
		nbToggle.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(nbWrap.style.display).toBe("none");
		expect(v.collapsedFocus.has("focus:@rel:同领域")).toBe(true);
	});
});
