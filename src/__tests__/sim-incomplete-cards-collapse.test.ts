/**
 * @jest-environment jsdom
 */

/**
 * 未完成笔记视图「头部卡 + 可收起」契约（2026-11-01 用户截图反馈）。
 *
 * 背景：原来是**三条无边界横条**（标题行 / 指标胶囊 / 筛选工具条）平铺在侧栏背景上，
 * 与下方列表行卡（secondary 底 + 1px 边）不是一个物种。用户要求：
 * 「头部也可以设计为卡片，作为头部卡片并且支持收起」。
 *
 * 契约：
 *  ① 头部是一张 `.vc-hcard` 卡：卡头恒有一行（图标 + 标题 + 概要 + 主 CTA + 收起 + ⋯）；
 *  ② 指标胶囊与筛选条都放进 `.vc-hcard-body`（同一个可收区域，不再各占一条横条）；
 *  ③ 点收起 → 卡片加 `is-collapsed`（body 由 CSS 隐藏，DOM 保留，再展开无需重建）；
 *  ④ 状态落盘 `headerCollapsed`（并同步旧 `cardsCollapsed`），重开视图保持收起；
 *  ⑤ 旧设置 `cardsCollapsed=true` 仍按收起处理 —— 升级后不该突然弹回来；
 *  ⑥ 收起不丢关键数字：概要仍给出「未达标 N · 总 M」。
 */

import { polyfillDom } from "./_sim-dom";
import { IncompleteNotesView } from "../views/incomplete-notes-view";

polyfillDom();

const EMPTY_SUMMARY = {
	total: 0, done: 0, recentDone: 0, incomplete: 0,
	excluded: 0, ignored: 0, avgProgress: 0, pendingWords: 0,
};

/** 只注入 renderDom 需要的字段（不起 ItemView 构造，避免真实 app/事件注册）。 */
function mkView(cfgOver: Record<string, unknown> = {}) {
	const saved = { n: 0 };
	const cfg: any = {
		targetWords: 20000, excludeFolders: [], excludeTags: [], ignoredPaths: [],
		...cfgOver,
	};
	const plugin: any = {
		settings: { incompleteNotes: cfg, incompleteGroups: [], pinnedGroups: {} },
		saveSettings: async () => {
			saved.n++;
		},
	};
	const view: any = Object.create(IncompleteNotesView.prototype);
	view.plugin = plugin;
	view.app = {};
	view.contentEl = document.createElement("div");
	view.stats = [];
	view.summary = { ...EMPTY_SUMMARY, total: 607, incomplete: 477 };
	view.filter = "incomplete";
	view.sort = "progress-asc";
	view.query = "";
	view.viewMode = "flat";
	view.collapsedGroups = new Set<string>();
	view.expandedSections = new Set<string>();
	view.draggingPath = null;
	view.dragEndedAt = 0;
	view.useExact = false;
	view.renderDom();
	return { view, cfg, saved };
}

const cardOf = (view: any): HTMLElement => view.contentEl.querySelector(".vc-hcard") as HTMLElement;
const bodyOf = (view: any): HTMLElement => cardOf(view).querySelector(".vc-hcard-body") as HTMLElement;
const toggleOf = (view: any): HTMLElement =>
	cardOf(view).querySelector(".vc-hcard-toggle") as HTMLElement;
/**
 * 图标现在挂在按钮内部的 `.vc-hcard-toggle-ico` 容器上（2026-11-02）。
 * 原因：Obsidian 的 setIcon 只 append 不清旧节点，同一元素反复 setIcon 会叠图标
 * （真机连点几次后卡头出现 4 个折叠箭头）。所以先拿容器再查 data-icon。
 */
const toggleIcoOf = (view: any): HTMLElement | null =>
	toggleOf(view)?.querySelector(".vc-hcard-toggle-ico") ?? null;

/** 点一下收起/展开，等到 setHeaderCollapsed（async：saveSettings → renderDom）落地。 */
async function clickToggle(view: any): Promise<void> {
	toggleOf(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
	for (let i = 0; i < 5; i++) await Promise.resolve();
	await new Promise((r) => setTimeout(r, 0));
}

describe("未完成笔记：头部卡", () => {
	it("头部是**一张卡**：标题 / 概要 / 主 CTA / 收起 / ⋯ 全在卡头里", () => {
		const { view } = mkView();
		const card = cardOf(view);
		expect(card).toBeTruthy();
		const head = card.querySelector(".vc-hcard-head") as HTMLElement;
		expect(head).toBeTruthy();
		expect(head.querySelector(".vc-hcard-title")?.textContent).toBe("未完成笔记");
		expect(head.querySelector(".vc-hcard-sum")?.textContent).toContain("未达标 477");
		// 一屏只留一颗实心主 CTA（按钮视觉走 .vc-vh-btn 体系，见 ui/header-card.ts）
		expect(head.querySelectorAll(".vc-hcard-acts .is-primary").length).toBe(1);
		expect(head.querySelector(".vc-hcard-toggle")).toBeTruthy();
		expect(head.querySelector(".vc-vh-more")?.getAttribute("aria-label")).toBeTruthy();
	});

	it("指标胶囊与筛选工具条都进了卡片体（不再各占一条无边界横条）", () => {
		const { view } = mkView();
		const body = bodyOf(view);
		expect(body).toBeTruthy();
		expect(body.querySelector(".vc-inc-cards")).toBeTruthy();
		expect(body.querySelector(".vc-inc-tb")).toBeTruthy();
		// 6 个指标胶囊一个不少（收起只是隐藏，DOM 保留）
		expect(body.querySelectorAll(".vc-inc-card").length).toBe(6);
	});

	it("默认展开：卡片不带 is-collapsed，按钮文案是「收起」+ chevrons-up", () => {
		const { view } = mkView();
		expect(cardOf(view).classList.contains("is-collapsed")).toBe(false);
		expect(toggleOf(view).textContent).toContain("收起");
		expect(toggleIcoOf(view)?.getAttribute("data-icon")).toBe("chevrons-up");
		expect(toggleOf(view).getAttribute("aria-expanded")).toBe("true");
	});

	it("点一下收起：卡片进 is-collapsed，按钮翻成「展开」+ chevrons-down，DOM 不销毁", async () => {
		const { view } = mkView();
		await clickToggle(view);
		expect(cardOf(view).classList.contains("is-collapsed")).toBe(true);
		expect(toggleOf(view).textContent).toContain("展开");
		expect(toggleIcoOf(view)?.getAttribute("data-icon")).toBe("chevrons-down");
		expect(toggleOf(view).getAttribute("aria-expanded")).toBe("false");
		// 重渲染后卡片体仍在（含 6 个胶囊），只是被 CSS 隐藏
		expect(bodyOf(view).querySelectorAll(".vc-inc-card").length).toBe(6);
	});

	it("状态落盘 headerCollapsed，并同步旧 cardsCollapsed；再点一次回到展开", async () => {
		const { view, cfg, saved } = mkView();
		await clickToggle(view);
		expect(cfg.headerCollapsed).toBe(true);
		expect(cfg.cardsCollapsed).toBe(true);
		expect(saved.n).toBeGreaterThan(0);

		await clickToggle(view);
		expect(cfg.headerCollapsed).toBe(false);
		expect(cardOf(view).classList.contains("is-collapsed")).toBe(false);
	});

	it("重开视图保持收起（新实例读落盘设置）", () => {
		const { view } = mkView({ headerCollapsed: true });
		expect(cardOf(view).classList.contains("is-collapsed")).toBe(true);
		expect(toggleOf(view).textContent).toContain("展开");
	});

	it("旧设置 cardsCollapsed=true 仍按收起处理（升级后不该突然弹回来）", () => {
		const { view } = mkView({ cardsCollapsed: true });
		expect(cardOf(view).classList.contains("is-collapsed")).toBe(true);
	});

	it("收起不丢关键数字：概要仍是「未达标 477 · 总 607」", () => {
		const { view } = mkView({ headerCollapsed: true });
		const sum = cardOf(view).querySelector(".vc-hcard-sum") as HTMLElement;
		expect(sum.textContent).toContain("未达标 477");
		expect(sum.textContent).toContain("总 607");
		expect(sum.textContent ?? "").not.toContain("undefined");
	});
});
