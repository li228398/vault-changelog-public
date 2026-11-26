/**
 * @jest-environment jsdom
 */

/**
 * 增量导出·暂存区视图「卡体可收起」契约。
 *
 * 演进：2026-10-21 时是「概览卡」独立一张卡、自带折叠头（箭头 + display:none）。
 * 2026-11-02 第二批头部卡片化后，「状态卡 + 概览卡」合成**一张头部卡**：
 * 六格统计进了卡体，收起走 `buildHeaderCard` 的 `.is-collapsed`（不再写内联 display）。
 *
 * 契约（改结构时跟着改这里，别删断言）：
 *  ① 默认展开：头卡存在、无 is-collapsed、卡体里恰好 6 格统计；
 *  ② 收起态（summaryCollapsed:true）：头卡带 is-collapsed，6 格仍在 DOM（再展开无需重建）；
 *  ③ 切换写回 settings.staging.summaryCollapsed 并保存；
 *  ④ 收起**不重渲染**（重渲会把列表滚动位置打回顶部）。
 */

import { polyfillDom } from "./_sim-dom";
import { StagingView } from "../views/staging-view";

polyfillDom();

function mkView(summaryCollapsed = false) {
	const saved = { n: 0 };
	const plugin: any = {
		settings: { staging: { summaryCollapsed } },
		saveSettings: async () => {
			saved.n++;
		},
	};
	const view: any = Object.create(StagingView.prototype);
	view.plugin = plugin;
	view.mode = "incremental";
	view.items = [];
	view.selected = new Set<string>();
	view.state = { baselineAt: null, excluded: [] };
	view.summaryCollapsed = summaryCollapsed;
	// 隔离：这里桩掉 renderDom，用来验证「切换时不重渲染」
	let renders = 0;
	view.renderDom = () => {
		renders++;
	};
	return { view, plugin, saved, renders: () => renders };
}

const cardOf = (root: HTMLElement) => root.querySelector(".vc-hcard.vc-stg-headcard") as HTMLElement;

describe("增量导出·暂存区：头部卡可收起", () => {
	it("默认展开：头卡存在、无 is-collapsed、卡体 6 格统计", () => {
		const { view } = mkView();
		const root = document.createElement("div");
		view.renderHeader(root);
		const card = cardOf(root);
		expect(card).toBeTruthy();
		expect(card.classList.contains("is-collapsed")).toBe(false);
		expect(card.querySelector(".vc-hcard-title")?.textContent).toContain("暂存区");
		expect(card.querySelectorAll(".vc-stg-stat").length).toBe(6);
	});

	it("收起态：头卡带 is-collapsed，6 格仍在 DOM 里", () => {
		const { view } = mkView(true);
		const root = document.createElement("div");
		view.renderHeader(root);
		const card = cardOf(root);
		expect(card.classList.contains("is-collapsed")).toBe(true);
		expect(card.querySelectorAll(".vc-stg-stat").length).toBe(6);
	});

	it("切换写回 settings.staging.summaryCollapsed 并保存，且不触发重渲染", async () => {
		const { view, plugin, saved, renders } = mkView(false);
		await view.toggleSummary();
		expect(plugin.settings.staging.summaryCollapsed).toBe(true);
		expect(saved.n).toBeGreaterThan(0);

		await view.toggleSummary();
		expect(plugin.settings.staging.summaryCollapsed).toBe(false);
		expect(renders()).toBe(0);
	});

	it("卡头摘要：展开态只给规模，收起态补上完整基线", () => {
		// 展开态下面就有六格统计，摘要不必再背基线（380 宽里会被截成「11-02 起 · 暂…」）
		const open = mkView(false);
		const r1 = document.createElement("div");
		open.view.renderHeader(r1);
		const openSum = cardOf(r1).querySelector(".vc-hcard-sum")?.textContent ?? "";
		expect(openSum).toBe("暂无变动");

		// 收起态 body 没了，摘要成为唯一信息源 → 带「起」的基线日期
		const closed = mkView(true);
		const r2 = document.createElement("div");
		closed.view.renderHeader(r2);
		const closedSum = cardOf(r2).querySelector(".vc-hcard-sum")?.textContent ?? "";
		expect(closedSum).toContain("暂无变动");
		expect(closedSum).toContain("起");
	});
});
