/**
 * @jest-environment jsdom
 */

// 块操作动作条 · 交互契约
// ------------------------------------------------------------------
// 锁的是"会导致用不动"的契约（不是像素）：
//   - 三组顺序固定（读 / 标 / 改），破坏性的"改"在最后
//   - 桌面浮层 vs 移动端贴底是**一套 DOM 两个类**，不是两套 UI（规范 §10 血案）
//   - 点动作后关条子；但多选这类 keepOpen 的动作点完**不关**（还要接着点别的行）
//   - Esc / 点外部要关；桌面滚动要关，**移动端滚动不能关**（翻着正文还要操作，§6.3）
//   - 同时只有一个条子

import { polyfillDom } from "./_sim-dom";
import {
	BODY_OPEN_CLS,
	closeBlockMenu,
	isBlockMenuOpen,
	showBlockMenu,
	updateBlockMenu,
	type BlockMenuAction,
} from "../ui/block-menu";

polyfillDom();

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

function mkActions(over: Partial<Record<string, Partial<BlockMenuAction>>> = {}) {
	const base: BlockMenuAction[] = [
		{ id: "copy", label: "复制块内容", group: "读", run: jest.fn() },
		{ id: "copy-link", label: "复制块链接", group: "读", run: jest.fn() },
		{ id: "underline", label: "添加下划线", group: "标", run: jest.fn() },
		{ id: "baseline", label: "标记为跨文档基线", group: "标", run: jest.fn() },
		{ id: "multi", label: "多选", group: "改", run: jest.fn(), keepOpen: true },
		{ id: "delete", label: "删除块", group: "改", run: jest.fn(), danger: true },
	];
	return base.map((a) => ({ ...a, ...(over[a.id] ?? {}) })) as (BlockMenuAction & {
		run: jest.Mock;
	})[];
}

function open(mobile = false, over: Record<string, Partial<BlockMenuAction>> = {}) {
	const actions = mkActions(over);
	showBlockMenu({
		title: mobile ? "已选 2 块" : "段落",
		preview: "块内容预览",
		x: 100,
		y: 100,
		mobile,
		onClose: jest.fn(),
		actions,
	});
	return { actions, el: document.querySelector(".vc-bmenu") as HTMLElement };
}

const btnByLabel = (el: HTMLElement, label: string): HTMLButtonElement =>
	Array.from(el.querySelectorAll<HTMLButtonElement>(".vc-bmenu-btn")).find(
		(b) => b.querySelector(".vc-bmenu-btn-label")?.textContent === label,
	) as HTMLButtonElement;

afterEach(() => {
	closeBlockMenu();
	document.body.innerHTML = "";
});

describe("信息架构（§5.4）", () => {
	it("三组顺序固定：读 → 标 → 改", () => {
		const { el } = open();
		expect(
			Array.from(el.querySelectorAll(".vc-bmenu-group-label")).map((e) => e.textContent),
		).toEqual(["读", "标", "改"]);
	});

	it("组内按钮顺序按传入顺序（复制块内容在复制块链接之前）", () => {
		const { el } = open();
		expect(
			Array.from(el.querySelectorAll(".vc-bmenu-btn-label")).map((e) => e.textContent),
		).toEqual(["复制块内容", "复制块链接", "添加下划线", "标记为跨文档基线", "多选", "删除块"]);
	});

	it("删除是危险样式（单独描边，不混在中间）", () => {
		const { el } = open();
		expect(btnByLabel(el, "删除块").classList.contains("is-danger")).toBe(true);
		expect(btnByLabel(el, "复制块内容").classList.contains("is-danger")).toBe(false);
	});

	it("「区间」组：有动作才出现，位置在标与改之间（原「排」位，2026-11-05）", () => {
		const actions: BlockMenuAction[] = [
			{ id: "copy", label: "复制块内容", group: "读", run: jest.fn() },
			{ id: "range-start", label: "设为起点", group: "区间", run: jest.fn() },
			{ id: "delete", label: "删除块", group: "改", run: jest.fn(), danger: true },
		];
		showBlockMenu({ title: "段落", mobile: false, actions });
		const el = document.querySelector(".vc-bmenu") as HTMLElement;
		expect(
			Array.from(el.querySelectorAll(".vc-bmenu-group-label")).map((e) => e.textContent),
		).toEqual(["读", "区间", "改"]);
	});

	it("空组不渲染（没有该组动作时不留空标题）", () => {
		const actions = mkActions().filter((a) => a.group !== "标");
		showBlockMenu({ title: "段落", mobile: false, actions });
		const el = document.querySelector(".vc-bmenu") as HTMLElement;
		expect(
			Array.from(el.querySelectorAll(".vc-bmenu-group-label")).map((e) => e.textContent),
		).toEqual(["读", "改"]);
	});
});

describe("两套形态：一套 DOM + .is-mobile（规范 §10）", () => {
	it("桌面：无 is-mobile、无遮罩、无「完成」", () => {
		const { el } = open(false);
		expect(el.classList.contains("is-mobile")).toBe(false);
		expect(document.querySelector(".vc-bmenu-mask")).toBeNull();
		expect(el.querySelector(".vc-bmenu-done")).toBeNull();
	});

	it("移动端：is-mobile + 遮罩 + 「完成」出口", () => {
		const { el } = open(true);
		expect(el.classList.contains("is-mobile")).toBe(true);
		expect(document.querySelector(".vc-bmenu-mask")).not.toBeNull();
		expect(el.querySelector(".vc-bmenu-done")).not.toBeNull();
	});

	it("标题在多选时显示「已选 N 块」", () => {
		const { el } = open(true);
		expect(el.querySelector(".vc-bmenu-title")?.textContent).toBe("已选 2 块");
	});

	it("移动端打开时 body 挂 vc-bmenu-open（CSS 靠它给正文底部留白），关闭即撤", () => {
		open(true);
		expect(document.body.classList.contains(BODY_OPEN_CLS)).toBe(true);
		closeBlockMenu();
		expect(document.body.classList.contains(BODY_OPEN_CLS)).toBe(false);
	});

	it("桌面不开这个类（浮层不贴底，不该动正文的滚动空间）", () => {
		open(false);
		expect(document.body.classList.contains(BODY_OPEN_CLS)).toBe(false);
	});
});

describe("点动作", () => {
	it("点动作 → 执行 + 自动关条子", () => {
		const { el, actions } = open();
		btnByLabel(el, "复制块内容").dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(actions[0].run).toHaveBeenCalled();
		expect(isBlockMenuOpen()).toBe(false);
	});

	it("keepOpen（多选）：执行但**不关**条子（还要接着点别的行）", () => {
		const { el, actions } = open();
		btnByLabel(el, "多选").dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(actions.find((a) => a.id === "multi")?.run).toHaveBeenCalled();
		expect(isBlockMenuOpen()).toBe(true);
	});

	it("置灰按钮：点不动，且 title 写清原因（§10#3 不静默失败）", () => {
		const { el, actions } = open(false, {
			"copy-link": { disabled: true, title: "这一行已经有锚点了，请直接复制" },
		});
		const b = btnByLabel(el, "复制块链接");
		expect(b.disabled).toBe(true);
		expect(b.getAttribute("title")).toContain("已经有锚点");
		b.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(actions.find((a) => a.id === "copy-link")?.run).not.toHaveBeenCalled();
		expect(isBlockMenuOpen()).toBe(true);
	});
});

describe("关闭（点外 / Esc / 滚动）", () => {
	it("Esc 关", async () => {
		open();
		await flush();
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		expect(isBlockMenuOpen()).toBe(false);
	});

	it("点外部关", async () => {
		open();
		await flush();
		document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
		expect(isBlockMenuOpen()).toBe(false);
	});

	it("点条子自己不关（否则一点按钮条子先没了）", async () => {
		const { el } = open();
		await flush();
		el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
		expect(isBlockMenuOpen()).toBe(true);
	});

	it("桌面：滚动即关（浮层会跟着错位）", async () => {
		open(false);
		await flush();
		window.dispatchEvent(new Event("scroll"));
		expect(isBlockMenuOpen()).toBe(false);
	});

	it("移动端：滚动**不关**（翻着正文还要操作，§6.3）", async () => {
		open(true);
		await flush();
		window.dispatchEvent(new Event("scroll"));
		expect(isBlockMenuOpen()).toBe(true);
	});

	it("关闭时回调 onClose（清高亮 / 退出多选靠它）", () => {
		const onClose = jest.fn();
		showBlockMenu({ title: "段落", mobile: false, actions: mkActions(), onClose });
		closeBlockMenu();
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("closeBlockMenu 幂等（连调两次不炸、回调只一次）", () => {
		const onClose = jest.fn();
		showBlockMenu({ title: "段落", mobile: false, actions: mkActions(), onClose });
		closeBlockMenu();
		closeBlockMenu();
		expect(onClose).toHaveBeenCalledTimes(1);
	});
});

describe("单例与就地更新", () => {
	it("同时只有一个条子（连点两处不会叠）", () => {
		open();
		open();
		expect(document.querySelectorAll(".vc-bmenu").length).toBe(1);
	});

	it("关掉后遮罩也一起移除（移动端不留一层透明膜挡着）", () => {
		open(true);
		closeBlockMenu();
		expect(document.querySelector(".vc-bmenu-mask")).toBeNull();
	});

	it("updateBlockMenu 就地改标题（多选时「已选 N 块」实时变）", () => {
		const { el } = open(false);
		updateBlockMenu({ title: "已选 5 块" });
		expect(el.querySelector(".vc-bmenu-title")?.textContent).toBe("已选 5 块");
		expect(document.querySelectorAll(".vc-bmenu").length).toBe(1);
	});

	it("updateBlockMenu 换动作态（多选打开后按钮变 is-on）", () => {
		const { el } = open(false);
		updateBlockMenu({
			actions: mkActions({ multi: { on: true, label: "多选：开" } }),
		});
		const b = btnByLabel(el, "多选：开");
		expect(b).toBeTruthy();
		expect(b.classList.contains("is-on")).toBe(true);
	});

	it("没开条子时 updateBlockMenu 是空操作（不抛）", () => {
		expect(() => updateBlockMenu({ title: "x" })).not.toThrow();
	});
});
