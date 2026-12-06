/**
 * @jest-environment jsdom
 */
import * as fs from "fs";
import { polyfillDom } from "./_sim-dom";
import { buildSideSwitcherItems, injectFromDom, injectSidebarSwitchers } from "../ui/side-switcher";
import { VIEW_CATALOG } from "../views/catalog";
import { buildCard } from "../ui/components";

polyfillDom();

/** 复刻真实 leaf 结构：`.workspace-leaf-content` 下同时有 `.view-header` 与 `.view-content`。 */
function fakeLeaf(type: string, side: "left" | "right" | "main", ws: any): any {
	const containerEl = document.createElement("div");
	containerEl.className = "workspace-leaf-content";
	const header = document.createElement("div");
	header.className = "view-header";
	const actions = document.createElement("div");
	actions.className = "view-actions";
	header.appendChild(actions);
	const content = document.createElement("div");
	content.className = "view-content";
	containerEl.append(header, content);
	return {
		containerEl,
		getRoot: () => (side === "left" ? ws.leftSplit : side === "right" ? ws.rightSplit : ws.rootSplit),
		view: { getViewType: () => type, containerEl: content },
	};
}

function makePlugin(types: Array<[string, "left" | "right" | "main"]>): any {
	const ws: any = { leftSplit: {}, rightSplit: {}, rootSplit: {} };
	const leaves = types.map(([t, s]) => fakeLeaf(t, s, ws));
	ws.iterateAllLeaves = (cb: (l: any) => void) => leaves.forEach(cb);
	return { app: { workspace: ws }, activateView: jest.fn(), leaves };
}

describe("视图切换器 ☰ 视图（位置无关）", () => {
	it("文档划线：与所有视图一样统一注入 ☰（2026-11-25 取消自渲染特例）", () => {
		const plugin = makePlugin([["vault-changelog-underlines", "right"]]);
		expect(injectSidebarSwitchers(plugin)).toBe(1);
		const root = plugin.leaves[0].containerEl as HTMLElement;
		expect(root.querySelectorAll(".vc-side-switcher")).toHaveLength(1);
		expect(injectSidebarSwitchers(plugin)).toBe(0);
	});

	it("卡片 emoji 图标不再变成灰色空圆按钮（setIcon 不认 emoji）", () => {
		const card = buildCard({
			icon: "🏷️",
			title: "标签树",
			content: document.createElement("div"),
		});
		expect(card.querySelector(".vc-card-icon")?.textContent).toContain("🏷️");
	});

	it("注入的 ☰ 是带图标的真按钮（setIcon 失败时有内联兜底）", () => {
		const plugin = makePlugin([["vault-changelog-tag-tree", "left"]]);
		injectSidebarSwitchers(plugin);
		const btn = plugin.leaves[0].containerEl.querySelector<HTMLElement>(".vc-side-switcher");
		expect(btn).toBeTruthy();
		expect(btn?.getAttribute("aria-label")).toBe("切换全部视图");
		expect(btn?.querySelector("svg")).toBeTruthy();
	});

	it("本插件视图无论开在主区/左/右都注入；别插件视图不注入；重复注入不叠加", () => {
		const plugin = makePlugin([
			["vault-changelog-doc-dup", "right"],
			["vault-changelog-tag-tree", "left"],
			["vault-changelog-dashboard", "main"], // 用户把"侧栏视图"拖到主区也必须有入口
			["obsidian-markdown", "right"],
		]);
		// 2026-11-25 强行统一：标签树也由注入器统一放 ☰，不再自渲染。
		expect(injectSidebarSwitchers(plugin)).toBe(3);
		expect(injectSidebarSwitchers(plugin)).toBe(0);

		const leaves = plugin.leaves;
		expect(leaves[0].containerEl.querySelectorAll(".vc-side-switcher").length).toBe(1);
		expect(leaves[1].containerEl.querySelectorAll(".vc-side-switcher").length).toBe(1);
		expect(leaves[2].containerEl.querySelectorAll(".vc-side-switcher").length).toBe(1);
		expect(leaves[3].containerEl.querySelectorAll(".vc-side-switcher").length).toBe(0);
	});

	it("主区视图：☰ 进原生 view-header 的 actions，不再单独占一行导航条（2026-11-23）", () => {
		const plugin = makePlugin([["vault-changelog-reading-calendar", "main"]]);
		injectSidebarSwitchers(plugin);
		const root = plugin.leaves[0].containerEl as HTMLElement;

		expect(root.querySelector(".view-header .view-actions .vc-side-switcher")).toBeTruthy();
		expect(root.querySelector(".vc-switch-strip")).toBeNull();
	});

	it("兜底：workspace 枚举不到时，直接扫 DOM 的 data-type 也能注入", () => {
		document.body.innerHTML = "";
		const plugin = makePlugin([]); // workspace 里一个 leaf 都没有
		const leafContent = document.createElement("div");
		leafContent.className = "workspace-leaf-content";
		leafContent.setAttribute("data-type", "vault-changelog-property-tree");
		leafContent.innerHTML = '<div class="view-content"></div>';
		document.body.appendChild(leafContent);

		expect(injectSidebarSwitchers(plugin)).toBe(0);
		expect(injectFromDom(plugin)).toBe(1);
		expect(leafContent.querySelector(".vc-switch-strip .vc-side-switcher")).toBeTruthy();
		expect(injectFromDom(plugin)).toBe(0);

		// 更常见的真实情况：官方 data-type 是 undefined，但视图工厂打了自有属性
		const marked = document.createElement("div");
		marked.className = "workspace-leaf-content vc-owned-view";
		marked.setAttribute("data-vc-view-type", "vault-changelog-doc-dup");
		marked.innerHTML = '<div class="view-content"></div>';
		document.body.appendChild(marked);
		expect(injectFromDom(plugin)).toBe(1);
		expect(marked.querySelector(".vc-switch-strip .vc-side-switcher")).toBeTruthy();
		document.body.innerHTML = "";
	});

	it("标签树：☰ 不再落到卡头/标题槽，统一由注入器管理（2026-11-25）", () => {
		const plugin = makePlugin([["vault-changelog-tag-tree", "left"]]);
		const root = plugin.leaves[0].containerEl as HTMLElement;
		const content = root.querySelector(".view-content") as HTMLElement;
		const head = document.createElement("div");
		head.className = "vc-hcard-head";
		const acts = document.createElement("div");
		acts.className = "vc-hcard-acts";
		head.appendChild(acts);
		const cardHead = document.createElement("div");
		cardHead.className = "vc-card-head";
		cardHead.createSpan({ cls: "vc-card-title", text: "标签树" });
		const slot = document.createElement("span");
		slot.className = "vc-tag-switcher-slot";
		slot.setAttribute("data-vc-switcher-slot", "1");
		cardHead.appendChild(slot);
		content.append(head, cardHead);

		expect(injectSidebarSwitchers(plugin)).toBe(1);
		expect(head.querySelector(".vc-side-switcher")).toBeNull();
		expect(cardHead.querySelector(".vc-side-switcher")).toBeNull();
		expect(root.querySelector(".view-header .vc-side-switcher")).toBeTruthy();
		expect(root.querySelectorAll(".vc-side-switcher")).toHaveLength(1);
	});

	it("侧栏原生 header 隐藏时：标签树/文档划线也走公共导航卡，清空正文后按钮仍在", () => {
		const plugin = makePlugin([
			["vault-changelog-tag-tree", "left"],
			["vault-changelog-underlines", "right"],
		]);
		for (const leaf of plugin.leaves) {
			(leaf.containerEl.querySelector(".view-header") as HTMLElement).style.display = "none";
		}
		expect(injectSidebarSwitchers(plugin)).toBe(2);
		for (const leaf of plugin.leaves) {
			const root = leaf.containerEl as HTMLElement;
			const card = root.querySelector<HTMLElement>(".vc-switch-strip.vc-nav-card")!;
			expect(card).toBeTruthy();
			expect(card.querySelectorAll(".vc-side-switcher")).toHaveLength(1);
			expect(card.querySelector(".vc-nav-more")).toBeTruthy();
			(root.querySelector(".view-content") as HTMLElement).innerHTML = "";
			expect(card.querySelector(".vc-side-switcher")).toBeTruthy();
		}
		expect(injectSidebarSwitchers(plugin)).toBe(0);
	});

	it("视图渲染时清空 .view-content 不会把 ☰ 一起清掉", () => {
		const plugin = makePlugin([["vault-changelog-doc-dup", "right"]]);
		injectSidebarSwitchers(plugin);
		const root = plugin.leaves[0].containerEl as HTMLElement;
		const content = root.querySelector(".view-content") as HTMLElement;
		content.innerHTML = "";

		// ☰ 在 .view-header 里，不在会被 contentEl.empty() 清空的正文里。
		expect(root.querySelector(".view-header .vc-side-switcher")).toBeTruthy();
		expect(injectSidebarSwitchers(plugin)).toBe(0);
		expect(root.querySelectorAll(".vc-side-switcher").length).toBe(1);
	});

	it("按钮是纯 ☰ 图标（省空间），二合一分段有统一浮起与指示条", () => {
		const src = fs.readFileSync("src/ui/side-switcher.ts", "utf8");
		expect(src).toContain("vc-side-switcher-ico");
		expect(src).not.toContain('label.textContent = "视图"');
		expect(src).toContain('btn.title = `切换全部视图');
		const css = fs.readFileSync("src/styles.css", "utf8");
		expect(css).toContain(".vc-switch-strip");
		expect(css).toContain(".vc-side-switcher-label");
		const tail = css.slice(css.lastIndexOf("2026-11-18 侧栏视图切换按钮显著性"));
		expect(tail).toContain("vc-dpr-mode.is-active::before");
		expect(tail).toContain("vc-seg-btn.is-active::before");
	});

	it("菜单列**全部**视图并按位置分组，勾当前，末尾接功能菜单", () => {
		const plugin = makePlugin([]);
		const items = buildSideSwitcherItems(plugin, "vault-changelog-tag-tree");
		expect(items.length).toBe(VIEW_CATALOG.length + 1);
		const groupLabel: Record<string, string> = { left: "左侧栏", right: "右侧栏", main: "主区" };
		for (const v of VIEW_CATALOG) {
			expect(items.some((it) => it.label === v.name && it.group === groupLabel[v.side])).toBe(true);
		}
		expect(items.find((it) => it.checked)?.label).toBe("标签树");
		expect(items[items.length - 1].label).toBe("全部视图（功能菜单）");
		expect(new Set(items.slice(0, -1).map((it) => it.group))).toEqual(
			new Set(["左侧栏", "右侧栏", "主区"]),
		);

		// 左侧栏视图带 side 打开；主区视图不带 side
		const leftView = VIEW_CATALOG.find((v) => v.side === "left")!;
		const mainView = VIEW_CATALOG.find((v) => v.side === "main")!;
		items.find((it) => it.label === leftView.name)!.onClick();
		expect(plugin.activateView).toHaveBeenCalledWith(leftView.type, "left");
		items.find((it) => it.label === mainView.name)!.onClick();
		expect(plugin.activateView).toHaveBeenCalledWith(mainView.type, undefined);

		// 261202 V-09：卡片工作台从 ☰ 切换器打开时落左侧栏
		items.find((it) => it.label === "卡片工作台")!.onClick();
		expect(plugin.activateView).toHaveBeenCalledWith("vault-changelog-card-workspace", "left");
	});
});
