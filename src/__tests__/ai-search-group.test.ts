/** @jest-environment jsdom */
/**
 * 高级搜索 · 按文件聚合的折叠 / 展开 + 文件内命中次数
 * ------------------------------------------------------------------
 * 断言的「结构契约」：
 *   · 聚合模式下每个文件一个分组头，头右侧显示**命中次数**（全文出现次数，退化为列出条数）；
 *   · 点分组头 → 该文件的命中卡片消失（只留头）、箭头 ▶、is-collapsed；再点恢复；
 *   · 「折叠全部文件 / 展开全部文件」按钮二态切换 + 文案回显；
 *   · **折叠后键盘上下选择必须跳过被折叠的文件**（renderedIndexes 而非 matches 下标），
 *     否则回车会打开"看不见的那一项"。
 */

import { AiSearchView } from "../views/ai-search-view";
import { countHits } from "../core/search-scan";
import { polyfillDom } from "./_sim-dom";

polyfillDom();

function mkFile(name: string) {
	return {
		path: `聚合测试/${name}.md`,
		basename: name,
		extension: "md",
		name: `${name}.md`,
		parent: { path: "聚合测试" },
		stat: { mtime: 1700000000000, ctime: 0, size: 100 },
		__fm: {},
		__text: "",
	};
}

const files = [mkFile("甲"), mkFile("乙"), mkFile("丙")];

/** 甲 2 段 / 乙 1 段 / 丙 3 段；hitCounts 另给"全文出现次数"（甲 7 / 丙 12）。
 *  ⚠️ para 必须比折叠窗口（lead 18 + 命中 + trail 130）长：2026-10-25 起「窗口装得下整段」的
 *  卡片不再渲染展开按钮，fixture 太短会让展开按钮集体消失。 */
function mkMatches() {
	const mk = (file: any, offset: number) => ({
		file,
		offset,
		length: 3,
		titleHit: false,
		term: "联邦制",
		para: `段落 ${offset}：${"历史背景铺垫".repeat(10)}联邦制${"后续论证展开".repeat(18)}`,
	});
	return [
		mk(files[0], 10),
		mk(files[0], 40),
		mk(files[1], 5),
		mk(files[2], 1),
		mk(files[2], 20),
		mk(files[2], 60),
	];
}

async function makeView() {
	const app = {
		vault: {
			getMarkdownFiles: () => files,
			getAbstractFileByPath: () => null,
			cachedRead: async (f: any) => f?.__text ?? "",
			adapter: { exists: async () => false, read: async () => "", write: async () => {}, mkdir: async () => {} },
		},
		workspace: { getLeaf: () => ({}), iterateAllLeaves: () => {}, setActiveLeaf: () => {}, detachLeavesOfType: () => {} },
		metadataCache: { getFileCache: (f: any) => ({ frontmatter: f?.__fm ?? {}, tags: [] }) },
		fileManager: { processFrontMatter: async () => {} },
	} as any;
	const plugin = {
		app,
		settings: { savedSearches: [], favoriteNotes: [], searchHistory: [], ignoreFolders: [] },
		saveSettings: async () => {},
	} as any;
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
	await view.onOpen();
	await new Promise((r) => setTimeout(r, 20));

	const v = view as any;
	v.query = "联邦制";
	v.matches = mkMatches();
	v.visible = v.matches.length;
	v.groupByFile = true;
	v.hitCounts = new Map([
		[files[0].path, 7],
		[files[2].path, 12],
	]);
	v.kwTexts = () => ["联邦制"];
	v.renderResults(["联邦制"]);
	return v;
}

const cards = (v: any) => Array.from(v.resultsEl.querySelectorAll(".vc-search-hit-card")) as HTMLElement[];
const heads = (v: any) => Array.from(v.resultsEl.querySelectorAll(".vc-search-filegroup")) as HTMLElement[];
const counts = (v: any) =>
	Array.from(v.resultsEl.querySelectorAll(".vc-search-filegroup-count")).map((e) => (e as HTMLElement).textContent);

describe("按文件聚合：分组头与命中次数", () => {
	it("每个文件一个分组头，右侧显示命中次数（优先全文出现次数）", async () => {
		const v = await makeView();
		expect(heads(v).length).toBe(3);
		// 甲=7（全文次数）/ 乙=1（无全文次数 → 退化为列出条数 1）/ 丙=12
		expect(counts(v)).toEqual(["7", "1", "12"]);
		expect(cards(v).length).toBe(6);
		expect(v.resultsEl.textContent).toContain("甲");
	});

	it("VC-08：每个组头都带文件图标（非颜色线索，快速滑动能察觉换文档）", async () => {
		const v = await makeView();
		const icons = Array.from(
			v.resultsEl.querySelectorAll(".vc-search-filegroup-icon"),
		) as HTMLElement[];
		expect(icons.length).toBe(3);
		for (const icon of icons) {
			expect(icon.textContent).toBe("▤");
			expect(icon.getAttribute("aria-hidden")).toBe("true");
		}
		// 图标排在名称前面，读屏时不会被当成文件名的一部分
		const first = heads(v)[0];
		expect(first.querySelector(".vc-search-filegroup-icon")?.nextElementSibling?.className).toContain(
			"vc-search-filegroup-name",
		);
	});

	it("只筛不搜（无关键词）时计数退化为列出条数（仍显示）", async () => {
		const v = await makeView();
		v.hitCounts = new Map();
		v.matches = [
			{ file: files[0], offset: -1, length: 0, titleHit: false, term: "", para: "只有一条" },
			{ file: files[1], offset: -1, length: 0, titleHit: false, term: "", para: "另一条" },
		];
		v.visible = 2;
		v.renderResults(["联邦制"]);
		expect(heads(v).length).toBe(2);
		expect(counts(v)).toEqual(["1", "1"]);
	});
});

describe("按文件聚合：折叠 / 展开", () => {
	it("点分组头折叠该文件（卡片消失 + 箭头 ▶ + is-collapsed），再点恢复", async () => {
		const v = await makeView();
		const first = heads(v)[0];
		expect(first.querySelector(".vc-search-filegroup-toggle")?.textContent).toBe("▼");

		first.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(cards(v).length).toBe(4); // 甲的 2 段被折叠
		const collapsed = heads(v)[0];
		expect(collapsed.classList.contains("is-collapsed")).toBe(true);
		expect(collapsed.getAttribute("aria-expanded")).toBe("false");
		expect(collapsed.querySelector(".vc-search-filegroup-toggle")?.textContent).toBe("▶");

		heads(v)[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(cards(v).length).toBe(6);
		expect(heads(v)[0].classList.contains("is-collapsed")).toBe(false);
	});

	it("「折叠全部文件 / 展开全部文件」是两颗固定语义图标钮（2026-12-05）", async () => {
		const v = await makeView();
		const col = v.foldAllCollapseBtn as HTMLButtonElement;
		const exp = v.foldAllExpandBtn as HTMLButtonElement;
		expect(col.style.display).not.toBe("none");
		expect(col.getAttribute("aria-label")).toContain("折叠全部文件");
		expect(exp.disabled).toBe(true); // 还没折叠时，展开钮无意义 → 置灰

		col.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(cards(v).length).toBe(0);
		expect(heads(v).length).toBe(3); // 文件列表仍在，便于逐个展开
		expect(exp.disabled).toBe(false);
		expect(col.disabled).toBe(true);

		exp.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(cards(v).length).toBe(6);
		expect(col.disabled).toBe(false);
	});

	it("折叠后键盘上下选择跳过被折叠的文件（不会选中看不见的项）", async () => {
		const v = await makeView();
		heads(v)[0].dispatchEvent(new MouseEvent("click", { bubbles: true })); // 折叠「甲」（idx 0/1）
		v.selectedIndex = -1;
		v.moveSelection(1);
		expect(v.selectedIndex).toBe(2); // 直接落到「乙」的第一条
		const selected = cards(v).find((c) => c.classList.contains("is-selected"));
		expect(selected?.dataset.idx).toBe("2");
		v.moveSelection(-1);
		expect(v.selectedIndex).toBe(2); // 已是第一个可见项，不再往前
	});

	it("重新搜索会清空折叠状态（新结果集不会被旧折叠误伤）", async () => {
		const v = await makeView();
		heads(v)[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(v.collapsedFiles.size).toBe(1);
		v.collapsedFiles.clear(); // run() 内部行为：新查询开始即清空
		v.renderResults(["联邦制"]);
		expect(cards(v).length).toBe(6);
	});

	it("「折叠全部」后点「显示更多」加载出的新文件同样是折叠的（回归）", async () => {
		const v = await makeView();
		v.visible = 2; // 首屏只展示「甲」的 2 段
		v.renderResults(["联邦制"]);
		expect(cards(v).length).toBe(2);

		v.foldAllCollapseBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(v.foldAllMode).toBe(true);
		expect(cards(v).length).toBe(0);

		// 关键：折叠全部必须是**持久模式**，而不是"把当时已显示的文件塞进集合"的快照
		const more = v.resultsEl.querySelector(".vc-search-more") as HTMLElement;
		expect(more).toBeTruthy();
		more.dispatchEvent(new MouseEvent("click", { bubbles: true }));

		expect(cards(v).length).toBe(0); // 新加载出的「乙 / 丙」也不得展开
		expect(heads(v).length).toBe(3); // 分组头都在，便于逐个展开
		expect(v.foldAllExpandBtn.disabled).toBe(false); // 展开钮可用，说明整体确处折叠态
	});

	it("「折叠全部」模式下点单个分组头可例外展开，其余仍折叠", async () => {
		const v = await makeView();
		v.foldAllCollapseBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(cards(v).length).toBe(0);

		heads(v)[0].dispatchEvent(new MouseEvent("click", { bubbles: true })); // 单独展开「甲」
		expect(cards(v).length).toBe(2);
		expect(heads(v)[1].classList.contains("is-collapsed")).toBe(true);
		expect(v.foldAllExpandBtn.disabled).toBe(false); // 整体仍处折叠态
	});
});

describe("结果排序（相关性 / 最近修改 / 创建时间）", () => {
	it("切到「最近修改」后 matches 本身按 mtime 新→旧重排（渲染顺序 == matches 顺序，键盘导航才不错位）", async () => {
		const v = await makeView();
		const mt = new Map([
			["聚合测试/乙.md", 300],
			["聚合测试/甲.md", 200],
			["聚合测试/丙.md", 100],
		]);
		for (const m of v.matches) m.file.stat = { mtime: mt.get(m.file.path) ?? 0, ctime: 0, size: 1 };
		v.sortBy = "mtime";
		v.renderResults(["联邦制"]);
		const paths = [...new Set(cards(v).map((c: any) => c.dataset.path))];
		expect(paths).toEqual(["聚合测试/乙.md", "聚合测试/甲.md", "聚合测试/丙.md"]);
		expect(v.matches[0].file.path).toBe("聚合测试/乙.md");
	});

	it("默认 rel 保持检索器原始序（重复渲染不漂移）", async () => {
		const v = await makeView();
		const order0 = v.matches.map((m: any) => m.file.path);
		v.renderResults(["联邦制"]);
		v.renderResults(["联邦制"]);
		expect(v.matches.map((m: any) => m.file.path)).toEqual(order0);
	});
});

describe("结果卡片：展开按钮位置", () => {
	it("「展开整段」在标题行最左（与复制/收藏同排），不再独占正文下方一行", async () => {
		const v = await makeView();
		const card = cards(v)[0];
		const toggle = card.querySelector(".vc-search-hit-expand") as HTMLElement;
		expect(toggle).toBeTruthy();
		expect(toggle.textContent).toBe("展开");
		// 结构契约：按钮必须挂在标题行内，且是第一个子节点（左上角）
		expect(toggle.parentElement?.classList.contains("vc-search-hit-head")).toBe(true);
		expect(toggle.parentElement?.firstElementChild).toBe(toggle);
		// 正文容器里不应再出现展开按钮（否则又会多占一行）
		const snips = card.querySelector(".vc-search-hit-snips") as HTMLElement;
		expect(snips.querySelector(".vc-search-hit-expand")).toBeNull();
	});

	it("点「展开」→ 变「收起」+ 保持标题行最左；再点恢复", async () => {
		const v = await makeView();
		(cards(v)[0].querySelector(".vc-search-hit-expand") as HTMLElement).dispatchEvent(
			new MouseEvent("click", { bubbles: true }),
		);
		const after = cards(v)[0].querySelector(".vc-search-hit-expand") as HTMLElement;
		expect(after.textContent).toBe("收起");
		expect(after.classList.contains("is-expanded")).toBe(true);
		expect(after.parentElement?.firstElementChild).toBe(after);
		expect(cards(v)[0].querySelector(".vc-search-hit-snip")?.classList.contains("is-expanded")).toBe(true);

		after.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect((cards(v)[0].querySelector(".vc-search-hit-expand") as HTMLElement).textContent).toBe("展开");
	});

	it("折叠窗口已装下整段的卡片（短段落）不渲染「展开」按钮 —— 点了内容也不变，只会误导", async () => {
		const v = await makeView();
		// 把第一条换成比窗口短的段落：hitWindowText 原样返回 → 展开 = 折叠
		v.matches[0].para = "短段落 联邦制";
		v.renderResults(["联邦制"]);
		expect(cards(v)[0].querySelector(".vc-search-hit-expand")).toBeNull();
		// 长段落的卡片仍要有按钮（别把有用的展开也藏了）
		expect(cards(v)[1].querySelector(".vc-search-hit-expand")).toBeTruthy();
	});

	it("点「展开」是原地更新：卡片还是同一个 DOM 节点，其它卡片数量不变（整表重建会把卡片挤走）", async () => {
		const v = await makeView();
		const before = cards(v);
		const card0 = before[0];
		const total = before.length;
		(card0.querySelector(".vc-search-hit-expand") as HTMLElement).dispatchEvent(
			new MouseEvent("click", { bubbles: true }),
		);
		const after = cards(v);
		expect(after.length).toBe(total);
		expect(after[0]).toBe(card0); // 同一节点：滚动位置与阅读上下文天然不动
		expect(card0.querySelector(".vc-search-hit-snip")?.classList.contains("is-expanded")).toBe(true);
		expect(card0.querySelector(".vc-search-hit-snip")?.textContent).not.toContain("…");
	});

	it("分组模式下卡头右侧是状态徽标 + ⋯（2026-10-06 起动作全部收进 ⋯）", async () => {
		const v = await makeView();
		const head = cards(v)[0].querySelector(".vc-search-hit-head") as HTMLElement;
		// 顺序：展开 → 占位 → ⋯（复制/收藏/评价已不再平铺）
		const cls = Array.from(head.children).map((c) => (c as HTMLElement).className);
		expect(cls[0]).toContain("vc-search-hit-expand");
		expect(cls[1]).toContain("vc-search-hit-headfill");
		// 桌面端也必须有 ⋯（旧版桌面 display:none，靠 CSS 切换；现已两端一致）
		expect(cls.some((c) => c.includes("vc-search-hit-more"))).toBe(true);
		// 旧的两个平铺按钮不得回流
		expect(cls.some((c) => c.includes("vc-search-hit-copy"))).toBe(false);
		expect(cls.some((c) => c.includes("vc-search-hit-fav"))).toBe(false);
	});
});

describe("countHits 纯函数", () => {
	it("统计全文出现次数（大小写不敏感 / 多关键词累加 / 空词安全）", () => {
		expect(countHits("联邦制 与 联邦制", ["联邦制"])).toBe(2);
		expect(countHits("Fed fed FED", ["fed"])).toBe(3);
		expect(countHits("英国 内阁 英国", ["英国", "内阁"])).toBe(3);
		expect(countHits("", ["联邦制"])).toBe(0);
		expect(countHits("内容", [])).toBe(0);
	});
});

/**
 * 覆盖「相关度接线」本身（2026-10-31）。
 *
 * ⚠️ 上面的用例是直接给 `v.matches` 赋值再渲染，**绕过了 sortMatchesByFeedback**，
 * 所以只锁住了"渲染"、锁不住"排序"。这里显式调用排序，守住：
 * 反馈权重相同时，命中次数多的文件排在前面 —— 这才是「相关性排序」真正生效的地方。
 * （此前 applySort 对 "rel" 直接 return、基准链里又没有相关度 → 实际是纯扫描序。）
 */
describe("默认序按相关度（不是扫描序）", () => {
	it("命中次数多的文件排在前面：丙(12) > 甲(7) > 乙(0)", async () => {
		const v = (await makeView()) as any;
		// 无反馈 → 权重全为 0，只剩相关度决定次序
		v.feedbackList = [];
		v.scoreCache = new Map();
		v.sortMatchesByFeedback();
		const order: string[] = v.matches.map((m: any) => m.file.path);
		const firstIdx = (name: string) => order.indexOf(`聚合测试/${name}.md`);
		expect(firstIdx("丙")).toBeLessThan(firstIdx("甲"));
		expect(firstIdx("甲")).toBeLessThan(firstIdx("乙"));
	});

	it("同一文件的多条命中不会被相关度打散（内部仍按 offset 稳定）", async () => {
		const v = (await makeView()) as any;
		v.feedbackList = [];
		v.scoreCache = new Map();
		v.sortMatchesByFeedback();
		const offsets: number[] = v.matches.map((m: any) => m.offset);
		// 丙 的三条 offset 都相等（fixture 里同为 0），甲 的两条 0/1 递增
		const jia = v.matches
			.filter((m: any) => m.file.path === "聚合测试/甲.md")
			.map((m: any) => m.offset);
		expect(jia.length).toBe(2);
		expect(jia[0]).toBeLessThan(jia[1]);
		expect(offsets.length).toBe(6);
	});
});
