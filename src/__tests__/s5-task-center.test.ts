/**
 * @jest-environment jsdom
 */

/**
 * S5 · 任务中心两条护栏（2026-10-29）
 *
 *  BH-30「全局折叠 / 展开卡顿」：原来点一次 `render()` 整视图重建（几百条 ≈ 几百毫秒）。
 *        改为只切每组 DOM（懒建 / 移除 body），视图不重建；按钮文案实时同步。
 *  BH-31「支持单独查看已完成任务」：统计胶囊加第三颗「已完成 N」，
 *        点它只看已完成（且放开 200 条渲染上限、已完成组自动展开）。
 */

import { polyfillDom } from "./_sim-dom";
import { TaskCenterView, type TaskItem } from "../views/task-center-view";

polyfillDom();

function shiftDay(n: number): string {
	const d = new Date();
	d.setDate(d.getDate() + n);
	const p = (x: number): string => String(x).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const mk = (over: Partial<TaskItem> = {}): TaskItem => ({
	kind: "todo",
	key: `todo#${over.title ?? "x"}`,
	title: "任务",
	due: shiftDay(0),
	...over,
});

function mkView(items: TaskItem[]): any {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const v = Object.create(TaskCenterView.prototype) as any;
	v.contentEl = document.createElement("div");
	v.items = items;
	v.loading = false;
	v.collapsed = new Set<string>();
	v.expanded = new Set<string>();
	v.groupExpanded = new Set<string>();
	v.expandAll = false;
	v.query = "";
	v.quickFilter = "";
	v.lastGroups = [];
	v.groupEls = new Map();
	v.groupToggleBtn = null;
	v.searchInput = null;
	v.refocusSearch = false;
	v.plugin = { settings: { taskCenterGroupMode: "date" }, saveSettings: async () => undefined };
	return v;
}

const click = (el: Element): void => {
	el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
};

const dateToggleBtn = (v: any): HTMLElement =>
	Array.from(v.contentEl.querySelectorAll<HTMLElement>(".vc-task-btn")).find((b) =>
		/折叠日期|展开日期/.test(b.textContent ?? ""),
	)!;

/** 「已完成」快捷胶囊：必须是 .is-done 那颗（排除左边那颗「已完成 N 项」摘要胶囊）。 */
const doneChip = (v: any): HTMLElement | undefined =>
	v.contentEl.querySelector<HTMLElement>(".vc-task-chip.is-done") ?? undefined;

describe("S5 · 任务中心", () => {
	it("BH-30 全局折叠 / 展开不再整视图重建（render 零调用）", () => {
		const v = mkView([
			mk({ title: "A", due: shiftDay(-1) }),
			mk({ title: "B", due: shiftDay(0) }),
		]);
		v.renderBlock = () => {};
		v.render();
		const spy = jest.spyOn(v, "render");
		expect(v.contentEl.querySelectorAll(".vc-task-row")).toHaveLength(2);

		click(dateToggleBtn(v)); // 折叠
		expect(spy).not.toHaveBeenCalled();
		expect(v.contentEl.querySelectorAll(".vc-task-row")).toHaveLength(0);
		expect(dateToggleBtn(v).textContent).toBe("展开日期");

		click(dateToggleBtn(v)); // 再展开
		expect(spy).not.toHaveBeenCalled();
		expect(v.contentEl.querySelectorAll(".vc-task-row")).toHaveLength(2);
	});

	it("BH-30 单组折叠也不重建视图", () => {
		const v = mkView([mk({ title: "A", due: shiftDay(0) })]);
		v.renderBlock = () => {};
		v.render();
		const spy = jest.spyOn(v, "render");
		click(v.contentEl.querySelector<HTMLElement>(".vc-task-grouphead")!);
		expect(spy).not.toHaveBeenCalled();
		expect(v.contentEl.querySelectorAll(".vc-task-row")).toHaveLength(0);
	});

	it("BH-31 点「已完成 N」只显示已完成项，未完成项全部隐藏", () => {
		const v = mkView([
			mk({ title: "没做完", due: shiftDay(0) }),
			mk({ title: "做完了", due: shiftDay(0), done: true }),
		]);
		v.renderBlock = () => {};
		v.render();
		const chip = doneChip(v);
		expect(chip).toBeTruthy();
		click(chip!);

		expect(v.quickFilter).toBe("done");
		const rows = v.contentEl.querySelectorAll(".vc-task-row");
		expect(rows).toHaveLength(1);
		expect((rows[0] as HTMLElement).classList.contains("is-done")).toBe(true);
		// 再次点击取消筛选
		click(doneChip(v)!);
		expect(v.quickFilter).toBe("");
		// 回到常规视图：已完成行消失（已完成组默认沉底折叠），只剩未完成那条
		expect(v.contentEl.querySelector(".vc-task-row.is-done")).toBeNull();
		expect(v.contentEl.querySelectorAll(".vc-task-row")).toHaveLength(1);
	});

	it("BH-31 只看已完成时放开 200 条渲染上限（完整清单，不像丢数据）", () => {
		const items: TaskItem[] = [];
		for (let i = 0; i < 205; i++) {
			items.push(mk({ title: `完成 ${i}`, due: shiftDay(0), done: true }));
		}
		const v = mkView(items);
		v.renderBlock = () => {};
		v.render();
		// 默认（沉底、未筛选）只收前 200 条，胶囊如实显示 200
		expect(doneChip(v)!.textContent).toContain("200");
		click(doneChip(v)!);
		expect(v.contentEl.querySelectorAll(".vc-task-row")).toHaveLength(205);
	});
});
