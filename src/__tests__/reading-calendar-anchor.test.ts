/**
 * @jest-environment jsdom
 */

/**
 * 读书日历 · 日期锚点（借阅日 / 完成日 / 到期日）
 * ------------------------------------------------------------------
 * 原先一张月历同时承载三套日期（添加日、已读日兜底、计划日只做逾期红框），
 * 同一格会出现「添加 2 本 · 完成 1 本 · 1 本逾期」的三源混合提示。
 * 本文件守住：锚点切换后每套日期各自成一张干净月历；以及「打开不是空态」的聚焦逻辑。
 * 驱动方式与 sim-reading-calendar.test.ts 一致：Object.create(prototype) 绕过 ItemView 构造。
 */

import { polyfillDom } from "./_sim-dom";
import { ReadingCalendarView } from "../views/reading-calendar-view";

polyfillDom();

function todayKey(): string {
	const d = new Date();
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 造一个最小 CalItem（真实结构含 file 等，这里只关心日期字段）。 */
function item(over: Partial<Record<string, unknown>> = {}): any {
	return {
		dateKey: "2026-09-01",
		done: undefined,
		plan: undefined,
		overdue: false,
		viaDone: false,
		status: "在读",
		...over,
	};
}

function makeView(anchor: "added" | "done" | "plan", items: any[]): any {
	const v = Object.create(ReadingCalendarView.prototype) as any;
	const now = new Date();
	v.year = now.getFullYear();
	v.month = now.getMonth() + 1;
	v.calendarCollapsed = false;
	v.selectedDate = todayKey();
	v.anchor = anchor;
	v.items = items;
	return v;
}

describe("读书日历 · 日期锚点", () => {
	it("借阅日：落在添加日（含已读日期兜底）", () => {
		const v = makeView("added", []);
		const it = item({ dateKey: "2026-09-01", done: "2026-09-20", plan: "2026-10-01" });
		expect(v.anchorDateOf(it)).toBe("2026-09-01");
	});

	it("完成日：落在已读日期；在读（无完成日）不进月历", () => {
		const v = makeView("done", []);
		expect(v.anchorDateOf(item({ dateKey: "2026-09-01", done: "2026-09-20" }))).toBe("2026-09-20");
		expect(v.anchorDateOf(item({ dateKey: "2026-09-01" }))).toBeNull();
	});

	it("到期日：落在计划日期；未排期的不进月历", () => {
		const v = makeView("plan", []);
		expect(v.anchorDateOf(item({ dateKey: "2026-09-01", plan: "2026-10-05" }))).toBe("2026-10-05");
		expect(v.anchorDateOf(item({ dateKey: "2026-09-01" }))).toBeNull();
	});

	it("索引按锚点分组，且过滤掉不适用的条目", () => {
		const v = makeView("plan", [
			item({ dateKey: "2026-09-01", plan: "2026-10-05" }),
			item({ dateKey: "2026-09-02", plan: "2026-10-05" }),
			item({ dateKey: "2026-09-03" }), // 无计划日 → 不进
		]);
		const idx = v.buildAnchorIndex();
		expect(idx.get("2026-10-05")?.length).toBe(2);
		expect(idx.has("2026-09-01")).toBe(false);
		expect(idx.has("2026-09-03")).toBe(false);
	});

	it("聚焦：今天没有记录 → 落到最近有记录的一天（打开不是空态）", () => {
		const v = makeView("added", [
			item({ dateKey: "2020-01-05" }),
			item({ dateKey: "2020-03-09" }),
			item({ dateKey: "2020-02-01" }),
		]);
		expect(v.pickFocusDate()).toBe("2020-03-09");
	});

	it("聚焦：今天有记录 → 仍停在今天（不把用户从今天拽走）", () => {
		const v = makeView("added", [
			item({ dateKey: "2020-01-05" }),
			item({ dateKey: todayKey() }),
		]);
		expect(v.pickFocusDate()).toBe(todayKey());
	});

	it("格子提示随锚点变，不再三源混说", () => {
		const items = [item({ dateKey: "2026-09-01", viaDone: false, overdue: true })];

		const added = makeView("added", items);
		expect(added.cellTitleParts(items).join(" · ")).toContain("添加 1 本");

		// 用包含断言：提示里还会带「完成度 X%」（两套百分比要显式区分，见 D）
		const done = makeView("done", items);
		expect(done.cellTitleParts(items).join(" · ")).toContain("完成 1 本");
		expect(done.cellTitleParts(items).join(" · ")).toContain("完成度");

		const plan = makeView("plan", items);
		expect(plan.cellTitleParts(items).join(" · ")).toContain("到期 1 本");
		expect(plan.cellTitleParts(items).join(" · ")).toContain("1 本逾期");
	});

	it("月历渲染出三个锚点按钮，默认选中「借阅日」", () => {
		const v = makeView("added", []);
		const r = document.createElement("div");
		v.renderCalendar(r);
		const btns = Array.from(r.querySelectorAll(".vc-rc-anchor")) as HTMLElement[];
		expect(btns.map((b) => b.textContent)).toEqual(["借阅日", "完成日", "到期日"]);
		// 选中项带 is-active（内联色值含 color-mix，在 jsdom 下会被 CSSOM 拒收，故用 class 断言）
		expect(btns[0].classList.contains("is-active")).toBe(true);
		expect(btns[1].classList.contains("is-active")).toBe(false);
		expect(btns[2].classList.contains("is-active")).toBe(false);
	});
});
