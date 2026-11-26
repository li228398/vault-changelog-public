/**
 * @jest-environment jsdom
 */

/**
 * 划线动作条（点击文档内划线弹出）· 交互契约
 * ------------------------------------------------------------------
 * 用户 2026-10-06：「点击文档编辑器内的划线类似微信划线的交互 复制 移除划线 引用」，
 * 并补充「引用也是复制但可以获取大纲文章信息，也就是大纲名称加上划线内容」。
 *
 * 这里锁的是**会导致用不动的契约**（不是像素）：
 *   - 三颗动作齐全、顺序固定（复制 / 移除划线 / 引用）
 *   - 点动作后动作条自己关掉（否则残留一个浮层挡着正文）
 *   - 点外部 / Esc / 滚动都要关（手机上尤其不能"关不掉"）
 *   - 同时只有一个（否则连点两处会叠出两个条）
 *   - 位置必须夹在视口内（跑到屏幕外就等于"点了没反应"）
 */

import { polyfillDom } from "./_sim-dom";
import { closeUnderlineMenu, copyTextToClipboard, showUnderlineMenu } from "../ui/underline-menu";

polyfillDom();

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** 打开一个动作条，返回元素与三个动作的 spy。 */
function open(over: Record<string, unknown> = {}) {
	const actions = { copy: jest.fn(), remove: jest.fn(), quote: jest.fn() };
	showUnderlineMenu({
		x: 100,
		y: 100,
		text: "综上所述，我们不宜全面否定",
		heading: "2.1 治理体系",
		actions,
		...over,
	});
	const el = document.body.querySelector<HTMLElement>(".vc-ulmenu");
	if (!el) throw new Error("动作条没出来");
	return { el, actions };
}

const btn = (el: HTMLElement, label: string): HTMLButtonElement => {
	const b = Array.from(el.querySelectorAll<HTMLButtonElement>(".vc-ulmenu-btn")).find(
		(x) => x.textContent === label,
	);
	if (!b) throw new Error(`没有「${label}」按钮`);
	return b;
};

afterEach(() => {
	closeUnderlineMenu();
	document.body.innerHTML = "";
});

describe("划线动作条 · 内容", () => {
	it("三颗动作按「复制 / 移除划线 / 引用」排列，并带大纲名与内容预览", () => {
		const { el } = open();
		expect(Array.from(el.querySelectorAll(".vc-ulmenu-btn")).map((b) => b.textContent)).toEqual([
			"复制",
			"移除划线",
			"引用",
		]);
		expect(el.querySelector(".vc-ulmenu-heading")?.textContent).toBe("2.1 治理体系");
		expect(el.querySelector(".vc-ulmenu-preview")?.textContent).toContain("综上所述");
		expect(el.getAttribute("role")).toBe("menu");
	});

	it("文档开头没有大纲时不留空标题行", () => {
		const { el } = open({ heading: undefined });
		expect(el.querySelector(".vc-ulmenu-heading")).toBeNull();
		expect(el.querySelector(".vc-ulmenu-preview")?.textContent).toContain("综上所述");
	});

	it("删除线：中间那颗按钮改叫「移除删除线」（2026-10-06 起删除线也接这套动作条）", () => {
		const { el } = open({ removeLabel: "移除删除线" });
		expect(Array.from(el.querySelectorAll(".vc-ulmenu-btn")).map((b) => b.textContent)).toEqual([
			"复制",
			"移除删除线",
			"引用",
		]);
	});
});

describe("划线动作条 · 动作", () => {
	it("点「复制」触发复制并收起动作条", () => {
		const { el, actions } = open();
		btn(el, "复制").dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(actions.copy).toHaveBeenCalledTimes(1);
		expect(document.body.querySelector(".vc-ulmenu")).toBeNull();
	});

	it("点「移除划线」触发移除（不误触复制 / 引用）", () => {
		const { el, actions } = open();
		btn(el, "移除划线").dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(actions.remove).toHaveBeenCalledTimes(1);
		expect(actions.copy).not.toHaveBeenCalled();
		expect(actions.quote).not.toHaveBeenCalled();
	});

	it("点「引用」触发引用复制", () => {
		const { el, actions } = open();
		btn(el, "引用").dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(actions.quote).toHaveBeenCalledTimes(1);
	});
});

describe("划线动作条 · 关闭", () => {
	it("Esc 关闭", async () => {
		open();
		await flush(); // 关闭监听是延后一轮挂的（否则会被触发它的那个 mousedown 立刻关掉）
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		expect(document.body.querySelector(".vc-ulmenu")).toBeNull();
	});

	it("点动作条外面关闭；点动作条自己内部不关闭", async () => {
		const { el } = open();
		await flush();
		el.querySelector(".vc-ulmenu-preview")!.dispatchEvent(
			new MouseEvent("mousedown", { bubbles: true }),
		);
		expect(document.body.querySelector(".vc-ulmenu")).toBeTruthy(); // 内部：还开着

		document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
		expect(document.body.querySelector(".vc-ulmenu")).toBeNull();
	});

	it("滚动页面时关闭（浮层跟着内容漂走会挡错位置）", async () => {
		open();
		await flush();
		window.dispatchEvent(new Event("scroll"));
		expect(document.body.querySelector(".vc-ulmenu")).toBeNull();
	});

	it("同时只允许一个：连开两次不会叠出两个条", () => {
		open({ x: 10, y: 10 });
		open({ x: 300, y: 300 });
		expect(document.body.querySelectorAll(".vc-ulmenu")).toHaveLength(1);
	});
});

describe("划线动作条 · 定位", () => {
	it("夹在视口内；屏幕下半部点划线时翻到触点上方", () => {
		const wDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
		const hDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
		// jsdom 不做布局（offsetWidth 恒为 0），量不出尺寸就测不了夹取逻辑 → 先给定尺寸
		Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 200 });
		Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 60 });
		try {
			// 视口（jsdom 默认）1024×768：x 超右边 → 贴右；y 在下半屏 → 翻到上方
			const { el } = open({ x: 1020, y: 700 });
			expect(el.style.left).toBe(`${1024 - 200 - 8}px`);
			expect(el.style.top).toBe(`${700 - 60 - 14}px`);

			// 左边越界 → 贴左 8px
			const { el: el2 } = open({ x: 10, y: 100 });
			expect(el2.style.left).toBe("8px");
		} finally {
			if (wDesc) Object.defineProperty(HTMLElement.prototype, "offsetWidth", wDesc);
			if (hDesc) Object.defineProperty(HTMLElement.prototype, "offsetHeight", hDesc);
		}
	});
});

describe("复制到剪贴板", () => {
	it("标准 API 可用时直接用，返回 true", async () => {
		const writeText = jest.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
		await expect(copyTextToClipboard("甲")).resolves.toBe(true);
		expect(writeText).toHaveBeenCalledWith("甲");
	});

	it("标准 API 失败且兜底也不可用时返回 false（调用方才能提示「复制失败」）", async () => {
		Object.defineProperty(navigator, "clipboard", {
			value: { writeText: jest.fn().mockRejectedValue(new Error("denied")) },
			configurable: true,
		});
		await expect(copyTextToClipboard("甲")).resolves.toBe(false);
	});
});
