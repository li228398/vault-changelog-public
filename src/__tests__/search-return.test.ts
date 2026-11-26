/**
 * @jest-environment jsdom
 */

// 「回到搜索」回程入口 · 契约
// ------------------------------------------------------------------
// 从搜索结果打开笔记后给一颗浮动胶囊，点一下回到刚才那屏结果。锁死五条：
//   ① 只有「打开的那篇」是活动文档时才显示（切走即隐，不当噪音）；
//   ② 文案带检索词与条数（用户能确认回到的是哪次搜索）；
//   ③ ✕ 关掉后同一篇不再弹；换一篇才复位；
//   ④ 搜索视图关掉 → 胶囊隐藏（不留点了没反应的按钮）；
//   ⑤ 点「回到搜索」→ 激活搜索 leaf + 让视图补跑结果 + 胶囊消失。

import { polyfillDom } from "./_sim-dom";
import {
	dismissSearchReturn,
	isSearchReturnOn,
	refreshSearchReturn,
	resetSearchReturnForTest,
	showSearchReturn,
} from "../ui/search-return";

polyfillDom();

const VIEW = "vault-changelog-ai-search";

function mkPlugin(opts: { activePath?: string | null; leaves?: unknown[] } = {}) {
	const leaf = { view: { ensureResults: jest.fn() } };
	const leaves = opts.leaves ?? [leaf];
	const plugin = {
		app: {
			workspace: {
				getActiveViewOfType: () =>
					opts.activePath ? { file: { path: opts.activePath } } : null,
				getLeavesOfType: () => leaves,
				revealLeaf: jest.fn(async () => {}),
				setActiveLeaf: jest.fn(),
			},
		},
	} as any;
	return { plugin, leaf };
}

const box = (): HTMLElement | null => document.querySelector(".vc-search-return");

/** 点「回到搜索」后 returnToSearch 里有两处 await，微任务数不定 → 用一个宏任务收口。 */
const flush = (): Promise<void> => new Promise((r) => window.setTimeout(r, 0));

function show(plugin: any, leaf: any, over: Record<string, unknown> = {}) {
	showSearchReturn(plugin, {
		searchLeaf: leaf,
		viewType: VIEW,
		path: "notes/a.md",
		query: "明朝",
		hits: 12,
		...over,
	});
}

afterEach(() => {
	// 模块级状态（含"手动关过哪篇"）必须一起清，否则上一个用例的 ✕ 会让下一个用例静默不弹
	resetSearchReturnForTest();
	document.body.innerHTML = "";
});

describe("显隐跟随活动文档", () => {
	it("打开的那篇是活动文档 → 显示", () => {
		const { plugin, leaf } = mkPlugin({ activePath: "notes/a.md" });
		show(plugin, leaf);
		expect(isSearchReturnOn()).toBe(true);
		expect(box()?.textContent).toContain("回到搜索");
	});

	it("切到别的笔记 → 隐藏；切回来 → 再显示", () => {
		const { plugin, leaf } = mkPlugin({ activePath: "notes/a.md" });
		show(plugin, leaf);
		const ws = plugin.app.workspace;
		ws.getActiveViewOfType = () => ({ file: { path: "notes/b.md" } });
		refreshSearchReturn(plugin);
		expect(isSearchReturnOn()).toBe(false);
		ws.getActiveViewOfType = () => ({ file: { path: "notes/a.md" } });
		refreshSearchReturn(plugin);
		expect(isSearchReturnOn()).toBe(true);
	});

	it("活动视图不是 Markdown（例如回到搜索页）→ 隐藏", () => {
		const { plugin, leaf } = mkPlugin({ activePath: null });
		show(plugin, leaf);
		expect(isSearchReturnOn()).toBe(false);
	});

	it("搜索视图已关闭（leaf 不在列表里）→ 隐藏，避免点了没反应", () => {
		const { plugin, leaf } = mkPlugin({ activePath: "notes/a.md", leaves: [] });
		show(plugin, leaf);
		expect(isSearchReturnOn()).toBe(false);
	});

	it("连调多次只建一个胶囊", () => {
		const { plugin, leaf } = mkPlugin({ activePath: "notes/a.md" });
		show(plugin, leaf);
		show(plugin, leaf);
		show(plugin, leaf);
		expect(document.querySelectorAll(".vc-search-return").length).toBe(1);
	});
});

describe("文案", () => {
	it("带检索词与结果条数", () => {
		const { plugin, leaf } = mkPlugin({ activePath: "notes/a.md" });
		show(plugin, leaf, { query: "明朝", hits: 12 });
		expect(box()?.textContent).toContain("明朝");
		expect(box()?.textContent).toContain("12 条");
	});

	it("没有检索词（只靠筛选）→ 退回通用文案，不出现空引号", () => {
		const { plugin, leaf } = mkPlugin({ activePath: "notes/a.md" });
		show(plugin, leaf, { query: "", hits: 3 });
		expect(box()?.textContent).toContain("回到搜索结果");
		expect(box()?.textContent).not.toContain("「」");
	});
});

describe("用户关闭", () => {
	it("点 ✕ → 移除，且同一篇再调不再弹", () => {
		const { plugin, leaf } = mkPlugin({ activePath: "notes/a.md" });
		show(plugin, leaf);
		box()
			?.querySelector<HTMLButtonElement>(".vc-search-return-close")
			?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(box()).toBeNull();
		show(plugin, leaf);
		expect(box()).toBeNull();
	});

	it("换一篇笔记 → 复位，能再弹", () => {
		const { plugin, leaf } = mkPlugin({ activePath: "notes/a.md" });
		show(plugin, leaf);
		dismissSearchReturn();
		show(plugin, leaf, { path: "notes/b.md" });
		expect(box()).not.toBeNull();
	});
});

describe("回到搜索", () => {
	it("点胶囊 → 激活搜索 leaf + 补跑结果 + 胶囊消失", async () => {
		const { plugin, leaf } = mkPlugin({ activePath: "notes/a.md" });
		show(plugin, leaf);
		box()
			?.querySelector<HTMLButtonElement>(".vc-search-return-go")
			?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		await flush();
		expect(plugin.app.workspace.setActiveLeaf).toHaveBeenCalledWith(leaf, { focus: true });
		expect(leaf.view.ensureResults).toHaveBeenCalled();
		expect(box()).toBeNull();
	});

	it("搜索 leaf 已被内核延迟加载 → 先唤醒再激活", async () => {
		const { plugin, leaf } = mkPlugin({ activePath: "notes/a.md" });
		const order: string[] = [];
		(leaf as any).loadIfDeferred = jest.fn(async () => {
			order.push("load");
		});
		plugin.app.workspace.setActiveLeaf = jest.fn(() => order.push("activate"));
		show(plugin, leaf);
		box()
			?.querySelector<HTMLButtonElement>(".vc-search-return-go")
			?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		await flush();
		expect(order).toEqual(["load", "activate"]);
	});
});
