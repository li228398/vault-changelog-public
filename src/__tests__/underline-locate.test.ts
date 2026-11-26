/**
 * @jest-environment jsdom
 */
/**
 * BH-33「文档内划线 / 删除线 → 定位到侧边栏无反应」的护栏（2026-10-28）。
 *
 * 锁的是**根因**而不是实现细节：
 *   ① 侧栏默认「仅划线」模式 → 文档里点的是**删除线**时，那一行压根不在列表里，
 *      再怎么找都找不到、且零反馈。定位必须按 kind 自动切到能看见它的模式。
 *   ② render() 是异步的，只重试一次不够 —— 但这一点用单测不好锁（要等计时器），
 *      这里只锁「目标已渲染出来时立刻命中并高亮」，轮询兜底由代码注释守住。
 */
import { UnderlineView } from "../views/underline-view";

/** 造一个最小可用的视图桩：不真渲染，只塞一行「删除线」的行进去。 */
function mkView(mode: "u" | "strike" | "all" = "u"): any {
	const view: any = Object.create(UnderlineView.prototype);
	view.contentEl = document.createElement("div");
	view.mode = mode;
	view.filter = "";
	view.render = () => {}; // 单测里不真跑 async render
	const row = document.createElement("div");
	row.className = "vc-ul-row";
	row.dataset.text = "废话";
	row.dataset.line = "3";
	row.dataset.kind = "strike";
	row.scrollIntoView = () => {}; // jsdom 没实现，补掉
	view.contentEl.appendChild(row);
	return view;
}

describe("文档标记 · 定位侧栏（BH-33）", () => {
	it("定位删除线时自动切到「全部」模式（否则那一行不在列表里 → 点了没反应）", () => {
		const view = mkView("u");
		view.scrollToItem(3, "废话", "strike");
		expect(view.mode).toBe("all");
	});

	it("当前模式已经能看到该类型时不乱切（尊重用户选的模式）", () => {
		const strikeView = mkView("strike");
		strikeView.scrollToItem(3, "废话", "strike");
		expect(strikeView.mode).toBe("strike");

		const allView = mkView("all");
		allView.scrollToItem(3, "废话", "u");
		expect(allView.mode).toBe("all");
	});

	it("目标行已渲染 → 立刻高亮（加上 vc-ul-flash，用户看得见落点）", () => {
		const view = mkView("all");
		view.scrollToItem(3, "废话", "strike");
		const row = view.contentEl.querySelector(".vc-ul-row") as HTMLElement;
		expect(row.classList.contains("vc-ul-flash")).toBe(true);
	});

	it("搜索过滤会把目标挡住 → 定位前先清空过滤", () => {
		const view = mkView("all");
		view.filter = "某关键词";
		view.scrollToItem(3, "废话", "strike");
		expect(view.filter).toBe("");
	});
});
