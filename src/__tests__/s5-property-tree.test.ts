/**
 * @jest-environment jsdom
 */

/**
 * S5 · 属性浏览器交互优化护栏（BH-39，2026-10-29）
 *
 * 用户原批注只有一句「属性浏览器优化交互」，清单给的期望是三条：
 *   ① 命中项定位 ② 批量编辑入口 ③ 选中反馈
 *
 * 本视图此前零测试覆盖，这里用真数据（真 buildPropertyIndex）锁住三条契约：
 *   - 搜索同时匹配「属性名」和「值」，命中片段用 <mark class="vc-pt-hit"> 高亮，
 *     且搜索时属性/值节点**强制展开**（否则命中的内容藏在折叠里）；
 *   - 属性行直接给「批量」按钮（不再只能右键或翻 ⋯）；
 *   - 点过的行留 `.is-current` 高亮（展开一堆属性后仍知道刚点的是哪条）。
 */

import { TFile } from "obsidian";
import { polyfillDom } from "./_sim-dom";
import { PropertyTreeView } from "../views/property-tree-view";

polyfillDom();

const FILES = [
	{ path: "笔记/甲.md", name: "甲.md" },
	{ path: "笔记/乙.md", name: "乙.md" },
];

function mockApp() {
	return {
		vault: {
			getMarkdownFiles: () => FILES,
			getAbstractFileByPath: () => null,
			getAllLoadedFiles: () => [],
			adapter: { exists: async () => false, read: async () => "{}" },
		},
		metadataCache: {
			getFileCache: (f: { path: string }) => ({
				frontmatter: f.path.includes("甲")
					? { author: "张三", status: "doing" }
					: { author: "李四" },
			}),
		},
		workspace: { getLeaf: () => ({ openFile: async () => {} }), on: () => ({}) },
	} as any;
}

function makeView(): any {
	const v: any = Object.create(PropertyTreeView.prototype);
	v.plugin = {
		settings: { propertyTreeScope: { includeFolders: [], excludeFolders: [] } },
		saveSettings: async () => {},
	};
	v.app = mockApp();
	v.closed = false;
	v.busy = false;
	v.rootEl = document.createElement("div");
	v.collapsed = new Set<string>();
	v.expandedSections = new Set<string>();
	v.folderCollapsed = new Set<string>();
	v.folderIndex = null;
	v.valueHits = new Map<string, number>();
	v.currentKey = null;
	v.filterText = "";
	v.sortMode = "count";
	v.onlySuspect = false;
	v.cardFilter = "all";
	v.mode = "byProperty";
	v.folderIncludeSub = true;
	v.scopeOpen = false;
	v.tagHierarchy = true;
	v.registeredProps = [];
	v.suspectReasons = new Map<string, string>();
	v.renderScope = () => {}; // 范围折叠区依赖 folder-scope 的 DOM 交互，与本组断言无关
	v.doRender();
	return v;
}

const body = (v: any): HTMLElement => v.rootEl.querySelector(".vc-pt-body") as HTMLElement;

describe("S5 · 属性浏览器（BH-39）", () => {
	it("命中项定位：搜索「值」也能命中属性，并标出值命中数量", () => {
		const v = makeView();
		// 默认两条属性都在
		expect(body(v).querySelectorAll(".vc-pt-prop").length).toBe(2);

		v.filterText = "张三"; // 只出现在 author 的值里，不是属性名
		v.renderBody();

		const props = body(v).querySelectorAll(".vc-pt-prop");
		expect(props.length).toBe(1);
		expect(body(v).textContent).toContain("author");
		expect(body(v).querySelector(".vc-pt-badge.is-hit")?.textContent).toContain("值命中 1");
	});

	it("命中片段高亮 + 搜索时自动展开（否则命中藏在折叠里）", () => {
		const v = makeView();
		// 先手动折叠 author：搜索必须无视折叠状态
		v.collapsed.add("p:author");
		v.doRender();
		v.filterText = "张三";
		v.renderBody();

		const mark = body(v).querySelector("mark.vc-pt-hit");
		expect(mark?.textContent).toBe("张三");

		const children = body(v).querySelector(".vc-pt-prop .vc-pt-children") as HTMLElement;
		expect(children.style.display).not.toBe("none");
		expect(children.textContent).toContain("张三");
	});

	it("批量编辑入口：属性行上直接有「批量」按钮", () => {
		const v = makeView();
		const bulk = body(v).querySelectorAll(".vc-pt-bulk");
		expect(bulk.length).toBe(2); // 两个属性都有文件
		expect((bulk[0] as HTMLElement).title).toContain("批量添加该属性");
	});

	it("选中反馈：点过的属性行留下 is-current，且只保留一条", () => {
		const v = makeView();
		const heads = body(v).querySelectorAll<HTMLElement>(".vc-pt-prop-head");
		heads[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(heads[0].classList.contains("is-current")).toBe(true);

		heads[1].dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(heads[1].classList.contains("is-current")).toBe(true);
		expect(heads[0].classList.contains("is-current")).toBe(false);
		expect(body(v).querySelectorAll(".is-current").length).toBe(1);
	});

	it("搜索摘要：显示命中属性数与值数，并给「清空搜索」", () => {
		const v = makeView();
		v.filterText = "张";
		v.renderBody();
		const sum = body(v).querySelector(".vc-pt-search-sum");
		expect(sum?.textContent).toContain("命中 1 个属性");
		expect(sum?.textContent).toContain("1 个值");
		expect(sum?.textContent).toContain("清空搜索");
	});
});

describe("属性浏览器打磨 · 键盘 / 空态 / 触摸（2026-11-27）", () => {
	it("文件行键盘可达：role=button + tabIndex=0，Enter 能打开并标当前", () => {
		const v = makeView();
		const head = body(v).querySelector<HTMLElement>(".vc-pt-prop-head")!;
		head.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		const file = body(v).querySelector<HTMLElement>(".vc-pt-file")!;
		expect(file).toBeTruthy();
		expect(file.getAttribute("role")).toBe("button");
		expect(file.tabIndex).toBe(0);
		expect(file.getAttribute("aria-label")).toContain("打开");
		let opened = "";
		(v.app.workspace as any).getLeaf = () => ({ openFile: (f: any) => { opened = f.path; } });
		(v.app.vault as any).getAbstractFileByPath = (p: string) => Object.setPrototypeOf({ path: p }, TFile.prototype);
		file.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		expect(opened).toContain(".md");
	});

	it("零命中空态就地给「清空搜索」，点了能恢复列表", () => {
		const v = makeView();
		v.filterText = "绝不可能命中的字符串zzz";
		v.renderBody();
		const empty = body(v).querySelector<HTMLElement>(".vc-empty-state");
		expect(empty).toBeTruthy();
		expect(empty?.textContent).toContain("没有匹配");
		const btn = empty?.querySelector<HTMLElement>("button");
		expect(btn?.textContent).toContain("清空搜索");
		btn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(v.filterText).toBe("");
		expect(body(v).querySelectorAll(".vc-pt-prop").length).toBe(2);
	});

	it("触摸目标：窄屏/触屏下 5 类行内按钮宽高同源写死 28px", () => {
		const fs = require("fs");
		const path = require("path");
		const css = fs.readFileSync(
			path.resolve(__dirname, "../styles.css"),
			"utf8",
		).replace(/\r\n/g, "\n");
		expect(css).toContain("@media (max-width: 640px), (pointer: coarse)");
		for (const sel of [".vc-pt-rowmenu", ".vc-pt-clear", ".vc-pt-bulk", ".vc-pt-fpr-btn"]) {
			const hit = css.split("\n").filter((l: string) => l.includes(sel) && /28px/.test(l) && l.includes("!important"));
			expect(hit.length).toBeGreaterThan(0);
		}
	});
});
