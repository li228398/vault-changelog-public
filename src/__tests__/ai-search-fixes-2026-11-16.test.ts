/** @jest-environment jsdom */
/**
 * 高级搜索自查修复（2026-11-16）
 * ------------------------------------------------------------------
 * 这一批修的都是「静默错」——界面照常出结果，只是结果是错的，肉眼很难发现：
 *  1. 标题模式把**否定词当正向词**、且 AND 退化成 OR（`甲 否乙` 会列出只含「乙」的标题）；
 *  2. `明朝` 改成 `否明朝` 时，词表里有「明朝」→ 既有正向行保留、否定行跳过 → **否定静默失效**；
 *  3. `战国 否明朝` 退格成 `战国` 后，「否」行**永不过期**（输入框删光了还在按否定词检索）；
 *  4. 命中高亮**串行 replace** 会二次扫到自己插入的 `<mark class="vc-search-hit">`，
 *     查询含 `mark` / `a` 这类 ASCII 片段时插出坏 HTML。
 */
import { AiSearchView } from "../views/ai-search-view";
import { highlightHtml } from "../core/search-scan";
import { polyfillDom } from "./_sim-dom";
import { swallow } from "../core/swallow";

polyfillDom();

/** 每篇文件带自己的 headings，方便断言标题模式 */
function mkFiles() {
	const mk = (i: number, headings: string[]) => ({
		path: `书架/note-${i}.md`,
		basename: `note-${i}`,
		extension: "md",
		name: `note-${i}.md`,
		parent: { path: "书架" },
		stat: { mtime: Date.now() - i * 1000, ctime: 0, size: 100 },
		__headings: headings,
		__text: "正文 联邦制 实践",
	});
	return [mk(0, ["明朝那些事"]), mk(1, ["内阁制"]), mk(2, ["内阁制与明朝"])];
}

function mockApp(files: any[]) {
	return {
		vault: {
			getMarkdownFiles: () => files,
			getAbstractFileByPath: (p: string) => files.find((f) => f.path === p) ?? null,
			cachedRead: async (f: any) => f?.__text ?? "",
			on: () => ({}),
			trigger: () => {},
			adapter: { exists: async () => false, read: async () => "", write: async () => {}, mkdir: async () => {} },
		},
		workspace: {
			on: () => ({}),
			trigger: () => {},
			getLeaf: () => ({ openFile: async () => {} }),
			iterateAllLeaves: () => {},
			setActiveLeaf: () => {},
			detachLeavesOfType: () => {},
		},
		metadataCache: {
			getFileCache: (f: any) => ({
				frontmatter: {},
				headings: (f?.__headings ?? []).map((h: string, i: number) => ({
					heading: h,
					level: 2,
					position: { start: { line: i } },
				})),
			}),
			on: () => ({}),
		},
		fileManager: { processFrontMatter: async () => {} },
	} as any;
}

const opened: any[] = [];
afterEach(() => {
	while (opened.length) {
		const v = opened.pop();
		try {
			v?.onClose?.();
		} catch (e) {
			swallow("__tests__/ai-search-fixes-2026-11-16.test:silent", e);
		}
	}
});

async function openView(settings: any = {}): Promise<any> {
	const app = mockApp(mkFiles());
	const plugin = { app, settings: { savedSearches: [], favoriteNotes: [], ignoreFolders: [], ...settings }, saveSettings: async () => {} } as any;
	const view = new AiSearchView({} as any, plugin);
	(view as any).app = app;
	const container = document.createElement("div");
	const header = document.createElement("div");
	header.className = "view-header";
	const content = document.createElement("div");
	content.className = "view-content";
	container.appendChild(header);
	container.appendChild(content);
	(view as any).containerEl = container;
	(view as any).contentEl = content;
	(view as any).registerEvent = () => {};
	opened.push(view);
	await view.onOpen();
	await new Promise((r) => setTimeout(r, 50));
	return view;
}

/** 模拟一次输入：写 query → 同步词表 → 检索 */
async function search(view: any, query: string) {
	view.query = query;
	view.syncTagsFromQuery();
	await view.run();
	return view.matches as any[];
}

const headingTexts = (matches: any[]) => matches.map((m) => m.heading?.text);

describe("标题模式必须走表达式求值（不能再把否定词当正向词）", () => {
	it("`内阁制 否明朝`：只列不含「明朝」的标题", async () => {
		const view = await openView();
		(view as any).titleOnly = true;
		const matches = await search(view, "内阁制 否明朝");
		expect(headingTexts(matches)).toEqual(["内阁制"]);
	});

	it("`内阁制 明朝`：AND 不能退化成 OR（只含一个词的标题不该命中）", async () => {
		const view = await openView();
		(view as any).titleOnly = true;
		const matches = await search(view, "内阁制 明朝");
		expect(headingTexts(matches)).toEqual(["内阁制与明朝"]);
	});
});

describe("词表 → 条件行的同步（否 不能静默失效 / 不能永不过期）", () => {
	const rowsOf = (view: any) => view.rows.map((r: any) => ({ text: r.text, not: r.not }));

	it("`明朝` 改成 `否明朝`：既有行必须变成否定（旧实现会保留正向行、否定失效）", async () => {
		const view = await openView();
		await search(view, "明朝");
		expect(rowsOf(view)).toEqual([{ text: "明朝", not: false }]);

		await search(view, "否明朝");
		expect(rowsOf(view)).toEqual([{ text: "明朝", not: true }]);
	});

	it("`战国 否明朝` 删成 `战国`：「否」行必须跟着消失（旧实现永不过期）", async () => {
		const view = await openView();
		await search(view, "战国 否明朝");
		expect(rowsOf(view)).toEqual([
			{ text: "战国", not: false },
			{ text: "明朝", not: true },
		]);

		await search(view, "战国");
		expect(rowsOf(view)).toEqual([{ text: "战国", not: false }]);
	});

	it("输入框删光：文本生成的行全部清掉，不留幽灵条件", async () => {
		const view = await openView();
		await search(view, "战国 否明朝");
		await search(view, "");
		expect(rowsOf(view)).toEqual([]);
	});

	it("用户手动勾过「否」的行 = 接管：文本再变也不动它", async () => {
		const view = await openView();
		await search(view, "战国");
		const row = view.rows[0];
		view.setRowLogic(row.id, { not: true }); // 手动勾「否」
		view.query = ""; // 输入框删光
		view.syncTagsFromQuery();
		expect(view.rows.map((r: any) => ({ text: r.text, not: r.not }))).toEqual([{ text: "战国", not: true }]);
	});
});

describe("搜索含义说明必须与引擎的「且先结合」一致（括号）", () => {
	/** 造三行：甲(且) 乙(且) 丙(或) —— 引擎口径 = (甲 且 乙) 或 丙 */
	async function threeRows(orOnLast: boolean) {
		const view = await openView();
		await search(view, "甲 乙 丙");
		const rows = view.rows;
		view.setRowLogic(rows[2].id, { connector: orOnLast ? "or" : "and" });
		view.updateExplain();
		return view;
	}

	it("混用「或」→ 每段「且」补括号（否则会被读成 甲 且 (乙 或 丙)）", async () => {
		const view = await threeRows(true);
		const text = (view as any).explainEl.textContent as string;
		expect(text).toContain("(「甲」 且 「乙」) 或 「丙」");
	});

	it("全是「且」→ 不加括号（别用括号淹没单条件层）", async () => {
		const view = await threeRows(false);
		const text = (view as any).explainEl.textContent as string;
		expect(text).toContain("「甲」 且 「乙」 且 「丙」");
		expect(text).not.toContain("(");
	});

	it("说明里的括号数量与引擎切段一致：段内 1 条不补括号", async () => {
		const view = await openView();
		await search(view, "甲 乙");
		const rows = view.rows;
		view.setRowLogic(rows[1].id, { connector: "or" });
		view.updateExplain();
		const text = (view as any).explainEl.textContent as string;
		expect(text).toContain("「甲」 或 「乙」");
		expect(text).not.toContain("(");
	});
});

describe("命中高亮不能二次扫到自己插入的标签", () => {
	it("`a` + `mark`：不得插出嵌套或坏标签", () => {
		const html = highlightHtml("a market mark", ["a", "mark"]);
		// 结构上：<mark> 里不许再出现 <mark
		const inner = Array.from(html.matchAll(/<mark class="vc-search-hit">([\s\S]*?)<\/mark>/g)).map((m) => m[1]);
		expect(inner.length).toBeGreaterThan(0);
		for (const seg of inner) expect(seg).not.toContain("<mark");
		// 开闭标签数量必须配对
		expect((html.match(/<mark class="vc-search-hit">/g) ?? []).length).toBe(
			(html.match(/<\/mark>/g) ?? []).length,
		);
	});

	it("重复词只包一层；正文里的 <script> 仍被转义", () => {
		const html = highlightHtml("<script>x</script> 甲", ["甲", "甲"]);
		expect(html).not.toContain("<script>");
		expect(html).toContain("&lt;script&gt;");
		expect((html.match(/<mark class="vc-search-hit">/g) ?? []).length).toBe(1);
	});

	it("大小写不敏感：查询 abc 命中 ABC", () => {
		expect(highlightHtml("ABC def", ["abc"])).toContain('<mark class="vc-search-hit">ABC</mark>');
	});
});

describe("切换排序后键盘选中态必须跟着结果对象走", () => {
	const mkMatch = (name: string, mtime: number) => ({
		file: { stat: { mtime, ctime: mtime } },
		heading: { text: name },
	});

	it("按 mtime 排序：选中的是 A，重排后回车仍打开 A", async () => {
		const view: any = await openView();
		const a = mkMatch("A", 100);
		const b = mkMatch("B", 300);
		const c = mkMatch("C", 200);
		view.matches = [a, b, c];
		view.selectedIndex = 0;
		view.sortBy = "mtime";
		view.applySort();
		expect(view.matches.map((m: any) => m.heading.text)).toEqual(["B", "C", "A"]);
		expect(view.matches[view.selectedIndex]).toBe(a);
		expect(view.selectedIndex).toBe(2);
	});

	it("切回相关性排序：选中对象同样不漂移", async () => {
		const view: any = await openView();
		const a = mkMatch("A", 100);
		const b = mkMatch("B", 300);
		const c = mkMatch("C", 200);
		view.matches = [a, b, c];
		view.selectedIndex = 0;
		view.relRank.set(a, 2);
		view.relRank.set(b, 0);
		view.relRank.set(c, 1);
		view.relRankReady = true;
		view.sortBy = "rel";
		view.applySort();
		expect(view.matches.map((m: any) => m.heading.text)).toEqual(["B", "C", "A"]);
		expect(view.matches[view.selectedIndex]).toBe(a);
	});

	it("没有选中项时保持 -1，不误选", async () => {
		const view: any = await openView();
		view.matches = [mkMatch("A", 100), mkMatch("B", 300)];
		view.selectedIndex = -1;
		view.sortBy = "mtime";
		view.applySort();
		expect(view.selectedIndex).toBe(-1);
	});
});

describe("重复结果折叠：默认只显首条，展开后全显", () => {
	it("折叠态：首条保留，从属项隐藏", async () => {
		const view: any = await openView();
		view.dupSiblings = new Map([[0, [0, 2, 5]], [2, [0, 2, 5]], [5, [0, 2, 5]]]);
		view.expandedDupGroups.clear();
		expect(view.isDupCollapsed(0)).toBe(false);
		expect(view.isDupCollapsed(2)).toBe(true);
		expect(view.isDupCollapsed(5)).toBe(true);
		expect(view.isDupCollapsed(7)).toBe(false);
	});

	it("展开态：整组都显示", async () => {
		const view: any = await openView();
		view.dupSiblings = new Map([[1, [1, 3]], [3, [1, 3]]]);
		view.expandedDupGroups.add(1);
		expect(view.isDupCollapsed(1)).toBe(false);
		expect(view.isDupCollapsed(3)).toBe(false);
	});

	it("非重复项不受折叠影响", async () => {
		const view: any = await openView();
		view.dupSiblings = new Map();
		expect(view.isDupCollapsed(0)).toBe(false);
	});
});
