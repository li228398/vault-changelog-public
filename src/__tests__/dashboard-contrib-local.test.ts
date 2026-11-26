/**
 * @jest-environment jsdom
 */

/**
 * 看板 · 贡献日历「点年/月只局部更新」护栏（2026-10-29 · BH-01）
 * ------------------------------------------------------------------
 * 血案：点「年 / 月」原来走 `this.render()` → 整个看板重建（重取 12 个月 +
 * 重建 20+ 张卡 + 整树替换）→ 用户看到「闪一下才变」「卡一下才出来」。
 * 用户原批注问的就是这句：「闪烁是视图整个重建？」
 * 这里钉死三条：
 *   ① 点年/月**不调用** render()（不整树重建）
 *   ② 日历本体被换掉（年视图结构 → 月视图结构）
 *   ③ 点当前已是的那颗按钮 = 完全无动作（原来会白闪一下）
 */
import { polyfillDom } from "./_sim-dom";
import { ChangelogDashboardView } from "../views/changelog-dashboard-view";

polyfillDom();

function mkView(): any {
	const v = Object.create(ChangelogDashboardView.prototype) as any;
	v.plugin = { settings: { heatColorMode: "spectral" } };
	v.contribView = "year";
	v.render = jest.fn();
	return v;
}

function mkDeps(): any {
	return {
		store: { setDayFilter: jest.fn() },
		state: { dayFilter: undefined },
		month: "2026-10",
	};
}

const DAYS = new Map<string, number>([["2026-10-05", 3]]);

function btnByText(card: HTMLElement, text: string): HTMLButtonElement {
	const b = Array.from(card.querySelectorAll("button")).find(
		(x) => (x.textContent ?? "").trim() === text,
	);
	if (!b) throw new Error(`找不到按钮：${text}`);
	return b as HTMLButtonElement;
}

describe("看板 · 贡献日历点年/月（BH-01）", () => {
	it("点「月」只换日历本体，不重建整个看板", () => {
		const v = mkView();
		const card = v.renderContribCard(mkDeps(), DAYS) as HTMLElement;

		// 初始是年视图（GitHub 式周列结构）
		expect(card.querySelector(".vc-card-body .vc-contrib-inner")).toBeTruthy();

		btnByText(card, "月").dispatchEvent(new MouseEvent("click", { bubbles: true }));

		// ① 不整树重建
		expect(v.render).not.toHaveBeenCalled();
		// ② 本体换成月视图（正交月历网格），年视图结构消失
		const body = card.querySelector(".vc-card-body");
		expect(body?.querySelector(".vc-contrib--month")).toBeTruthy();
		expect(body?.querySelector(".vc-contrib-inner")).toBeNull();
	});

	it("点当前已是的那颗按钮 = 无动作（不再白闪一下）", () => {
		const v = mkView();
		const card = v.renderContribCard(mkDeps(), DAYS) as HTMLElement;
		const before = card.querySelector(".vc-card-body")?.innerHTML;

		btnByText(card, "年").dispatchEvent(new MouseEvent("click", { bubbles: true }));

		expect(v.render).not.toHaveBeenCalled();
		expect(card.querySelector(".vc-card-body")?.innerHTML).toBe(before);
	});
});
