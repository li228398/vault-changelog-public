/**
 * @jest-environment jsdom
 */
// 统一「更多菜单」组件护栏（2026-10-28 · S0-G3）。
//
// 抽这个组件的理由是"同一条收敛动作被写了 8 遍"（人工验收里 BX-14/19、BH-06/13/16/47/48）。
// 所以这里钉死 4 条约定，避免以后各视图又各写一套：
//   ① 分组变化自动插分隔线（不再手工 addSeparator 数位置）
//   ② 没有 onClick 或显式 disabled 的项自动灰掉，灰项必须带原因（写进标题）
//   ③ 点击回调被包成 async 安全的 void 调用
//   ④ `⋯` 按钮点击不冒泡（卡片整卡点击=打开笔记，不拦会连带触发）
import { Menu } from "obsidian";
import { buildMoreButton, openMoreMenu } from "../ui/more-menu";

/** Menu 桩把最近一次实例挂在 __last（见 obsidian-shim.cjs）。 */
function lastMenu(): any {
	return (Menu as any).__last;
}

function titles(menu: any): string[] {
	return (menu?.items ?? []).map((i: any) => String(i.title));
}

describe("统一更多菜单 · openMoreMenu", () => {
	beforeEach(() => {
		(Menu as any).__last = undefined;
	});

	it("分组变化时自动插分隔线（同组内不插）", () => {
		openMoreMenu([
			{ label: "展开全文", onClick: () => {} },
			{ label: "跳转", onClick: () => {}, group: "nav" },
			{ label: "复制", onClick: () => {}, group: "nav" },
			{ label: "移除", onClick: () => {}, group: "danger", danger: true },
		]);
		expect(titles(lastMenu())).toEqual(["展开全文", "---", "跳转", "复制", "---", "移除"]);
	});

	it("没有 onClick 的项自动灰掉，并把原因拼进标题", () => {
		openMoreMenu([{ label: "删除", reason: "仅单选时可用" }]);
		const item = lastMenu().items[0];
		expect(item.disabled).toBe(true);
		expect(item.title).toBe("删除（仅单选时可用）");
	});

	it("显式 disabled 也灰掉，且不挂 handler", () => {
		openMoreMenu([{ label: "重扫", disabled: true, onClick: () => {} }]);
		const item = lastMenu().items[0];
		expect(item.disabled).toBe(true);
		expect(item.handler).toBeNull();
	});

	it("点击执行回调（异步也安全）", async () => {
		const fn = jest.fn();
		openMoreMenu([{ label: "X", onClick: fn }]);
		await lastMenu().items[0].handler();
		expect(fn).toHaveBeenCalledTimes(1);
	});

	it("checked 透传（筛选 / 开关类条目）", () => {
		openMoreMenu([{ label: "只看未完成", checked: true, onClick: () => {} }]);
		expect(lastMenu().items[0].checked).toBe(true);
	});

	it("空条目 / 空 label 不产生菜单项", () => {
		openMoreMenu([{ label: "   " }, { label: "" }]);
		expect(lastMenu().items).toHaveLength(0);
	});
});

describe("统一更多菜单 · buildMoreButton", () => {
	beforeEach(() => {
		(Menu as any).__last = undefined;
	});

	it("挂载统一 class、无障碍属性，点击开菜单且不冒泡", () => {
		const host = document.createElement("div");
		const outer = jest.fn();
		host.addEventListener("click", outer);
		const btn = buildMoreButton(host, [{ label: "A", onClick: () => {} }]);

		expect(btn.className).toBe("vc-btn is-ghost is-icon");
		expect(btn.getAttribute("role")).toBe("button");
		expect(btn.getAttribute("tabindex")).toBe("0");
		expect(btn.getAttribute("aria-label")).toBe("更多操作");
		expect(host.contains(btn)).toBe(true);

		btn.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 10, clientY: 20 }));
		expect(outer).not.toHaveBeenCalled();
		expect(titles(lastMenu())).toEqual(["A"]);
	});

	it("键盘 Enter / 空格也能开（走锚点定位）", () => {
		const host = document.createElement("div");
		const btn = buildMoreButton(host, [{ label: "B", onClick: () => {} }]);
		btn.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		expect(titles(lastMenu())).toEqual(["B"]);
	});

	it("条目函数式懒解析（菜单内容随视图状态变）", () => {
		let n = 0;
		const host = document.createElement("div");
		const btn = buildMoreButton(host, () => [{ label: `第${++n}次`, onClick: () => {} }]);
		btn.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 1, clientY: 1 }));
		expect(titles(lastMenu())).toEqual(["第1次"]);
		btn.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 1, clientY: 1 }));
		expect(titles(lastMenu())).toEqual(["第2次"]);
	});

	it("空条目时点开也不炸（不建空菜单）", () => {
		const host = document.createElement("div");
		const btn = buildMoreButton(host, []);
		expect(() =>
			btn.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 1, clientY: 1 })),
		).not.toThrow();
		expect(lastMenu()).toBeUndefined();
	});
});
