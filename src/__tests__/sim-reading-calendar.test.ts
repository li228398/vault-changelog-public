/**
 * @jest-environment jsdom
 */

/**
 * 读书日历（ReadingCalendarView）月历折叠契约
 * ------------------------------------------------------------------
 * 用户要求：读书日历的折叠应和变动日历一致 —— 折叠后**只显示「本周」一行**，
 * 而非完全隐藏（旧实现把卡片 body 整体 display:none）。
 * 驱动方式与 sim-calendar-view.test.ts 一致：Object.create(prototype) 绕过 ItemView 构造，
 * 只注入 renderCalendar 所需字段（year/month/calendarCollapsed/items/selectedDate）。
 */

import { TFile } from "obsidian";
import { polyfillDom } from "./_sim-dom";
import { ReadingCalendarView } from "../views/reading-calendar-view";

polyfillDom();

function makeView(over: { year?: number; month?: number; collapsed?: boolean } = {}): any {
	const v = Object.create(ReadingCalendarView.prototype) as any;
	const now = new Date();
	v.year = over.year ?? now.getFullYear();
	v.month = over.month ?? now.getMonth() + 1;
	v.calendarCollapsed = over.collapsed ?? false;
	v.items = []; // 折叠/行数断言与具体条目无关，留空即可
	v.selectedDate = null;
	return v;
}

const root = () => document.createElement("div");

describe("读书日历 · 月历折叠", () => {
	it("展开态渲染整月：非空格子数 = 当月天数（2026-09 = 30）", () => {
		const v = makeView({ year: 2026, month: 9, collapsed: false });
		const r = root();
		v.renderCalendar(r);
		const filled = r.querySelectorAll(".vc-rc-cell:not(.is-empty)");
		expect(filled.length).toBe(30);
		// 首尾补满：整月网格必须是 7 的整数倍（完整矩形），不能出现"没有格线的大块灰区"
		const all = r.querySelectorAll(".vc-rc-cell");
		expect(all.length % 7).toBe(0);
		// 占位格也要带格线（否则首尾灰块看起来像残缺外框）
		const empties = Array.from(all).filter((c) => c.classList.contains("is-empty")) as HTMLElement[];
		expect(empties.length).toBeGreaterThan(0);
		for (const e of empties) {
			expect(e.style.boxShadow).toContain("var(--background-modifier-border)");
		}
		// 周起始日表头始终 7 个
		expect(r.querySelectorAll(".vc-rc-wd").length).toBe(7);
		// 展开态按钮文案是「收起」
		expect((r.querySelector(".vc-rc-cal-toggle") as HTMLElement).textContent).toContain("收起");
	});

	it("折叠态只渲染「一行 7 格」，且周起始日表头仍在", () => {
		const v = makeView({ year: 2026, month: 9, collapsed: true });
		const r = root();
		v.renderCalendar(r);
		const cells = r.querySelectorAll(".vc-rc-cell");
		expect(cells.length).toBe(7); // 恰好一行
		const filled = r.querySelectorAll(".vc-rc-cell:not(.is-empty)");
		expect(filled.length).toBeGreaterThanOrEqual(1);
		expect(filled.length).toBeLessThanOrEqual(7);
		expect(r.querySelectorAll(".vc-rc-wd").length).toBe(7); // 表头不丢
		// 折叠态按钮文案：下一步是「展开全月」。
		// 2026-11-02 改：原来的第三态「完全隐藏」并进了头卡收起 —— 同一个能力不该有两个入口。
		expect((r.querySelector(".vc-rc-cal-toggle") as HTMLElement).textContent).toContain("展开");
	});

	it("折叠态锚定今天所在周（当月含今天时，今天必在其中）", () => {
		const now = new Date();
		const v = makeView({ year: now.getFullYear(), month: now.getMonth() + 1, collapsed: true });
		const r = root();
		v.renderCalendar(r);
		const days = Array.from(r.querySelectorAll(".vc-rc-cell:not(.is-empty) .vc-rc-num")).map((e) =>
			Number((e as HTMLElement).textContent),
		);
		expect(days).toContain(now.getDate());
	});

	it("当前月含今天：折叠行 = 今天所在**完整一周**（周日..周六，跨月日也显示）", () => {
		const now = new Date();
		const v = makeView({ year: now.getFullYear(), month: now.getMonth() + 1, collapsed: true });
		const r = root();
		v.renderCalendar(r);
		const d = now.getDate();
		const weekFirst = d - new Date(now.getFullYear(), now.getMonth(), d).getDay();
		const days = Array.from(r.querySelectorAll(".vc-rc-cell:not(.is-empty) .vc-rc-num")).map((e) =>
			Number((e as HTMLElement).textContent),
		);
		// 旧实现把区间夹到当月边界 → 月末那周只剩半行（27/28/29/30 + 隐藏空位），像残缺网格；
		// 现在始终渲染完整 7 天，跨月的日子淡化显示（用户 2026-09-28 反馈「格子怪异」）。
		expect(days.length).toBe(7);
		expect(days).toContain(d);
		// 首格 = 本周周日（可能落到上月，此时序号是上月的日期）
		expect(days[0]).toBe(new Date(now.getFullYear(), now.getMonth(), weekFirst).getDate());
	});
});

describe("读书日历 · 折叠状态落盘", () => {
	it("切换月历折叠会写回 settings.readingCalendar（重开视图保持）", () => {
		const v = makeView({ year: 2026, month: 9, collapsed: false });
		v.plugin = { settings: { readingCalendar: {} }, saveSettings: async () => {} };
		v.doRender = () => {};
		const r = root();
		v.renderCalendar(r);
		(r.querySelector(".vc-rc-cal-toggle") as HTMLElement).dispatchEvent(
			new MouseEvent("click", { bubbles: true }),
		);
		expect(v.calendarCollapsed).toBe(true);
		expect(v.plugin.settings.readingCalendar.calendarCollapsed).toBe(true);
	});

	it("储值不可用（无 plugin.settings）时切换不抛错", () => {
		const v = makeView({ year: 2026, month: 9, collapsed: false });
		v.doRender = () => {};
		const r = root();
		v.renderCalendar(r);
		expect(() =>
			(r.querySelector(".vc-rc-cal-toggle") as HTMLElement).dispatchEvent(
				new MouseEvent("click", { bubbles: true }),
			),
		).not.toThrow();
	});

	it("两态：收起态再点一下 → 回到整月（不再有「完全隐藏」这一步）", () => {
		const v = makeView({ year: 2026, month: 9, collapsed: true });
		v.plugin = { settings: { readingCalendar: {} }, saveSettings: async () => {} };
		v.doRender = () => {};
		const r = root();
		v.renderCalendar(r);
		(r.querySelector(".vc-rc-cal-toggle") as HTMLElement).dispatchEvent(
			new MouseEvent("click", { bubbles: true }),
		);
		expect(v.calendarCollapsed).toBe(false);
		expect(v.plugin.settings.readingCalendar.calendarCollapsed).toBe(false);
		// calendarHidden 不再由这颗按钮设置（它还留着只作旧数据兼容）
		expect(v.calendarHidden).toBeFalsy();
	});

	it("头卡收起 → 日历整块不渲染（一收到底，用户 2026-11-02）", () => {
		const v = makeView({ year: 2026, month: 9, collapsed: false });
		v.headerCollapsed = true;
		const r = root();
		v.renderCalendar(r);
		expect(r.querySelectorAll(".vc-rc-cell").length).toBe(0);
		expect(r.querySelector(".vc-rc-cal-toggle")).toBeNull();
	});

	it("旧数据兼容：calendarHidden=true 时同样不渲染（老用户仍能靠头卡「显示日历」切回）", () => {
		const v = makeView({ year: 2026, month: 9, collapsed: false });
		v.calendarHidden = true;
		const r = root();
		v.renderCalendar(r);
		expect(r.querySelectorAll(".vc-rc-cell").length).toBe(0);
	});
});

describe("读书日历 · 时间线文档条阅读进度", () => {
	function mkFile(name: string): any {
		const f: any = {
			path: `a/${name}.md`,
			name: `${name}.md`,
			basename: name,
			extension: "md",
		};
		Object.setPrototypeOf(f, TFile.prototype);
		return f;
	}
	function mkItem(over: any): any {
		return {
			status: "在读",
			progress: 0,
			overdue: false,
			hasTime: true,
			viaDone: false,
			timeKey: "10:00",
			plan: "",
			done: "",
			dateKey: "2026-09-18",
			words: 100,
			...over,
			file: over.file ?? mkFile(over.name ?? "笔记"),
		};
	}
	function mkView(): any {
		const v = Object.create(ReadingCalendarView.prototype) as any;
		v.plugin = { focusBookshelfNote: async () => {}, app: {} };
		return v;
	}

	it("文档条显示该文档的阅读进度条：在读按真实百分比，已读无字段也视为 100%", () => {
		const v = mkView();
		const axis = document.createElement("div");
		v.renderTimelineRow(axis, mkItem({ name: "在读中", status: "在读", progress: 35 }));
		v.renderTimelineRow(axis, mkItem({ name: "读完啦", status: "已读", progress: 0 }));
		const fills = axis.querySelectorAll(".vc-rc-tl-prog-fill");
		expect(fills.length).toBe(2);
		expect((fills[0] as HTMLElement).style.width).toBe("40%"); // 35 四舍五入到 40（10 步进）
		expect((fills[1] as HTMLElement).style.width).toBe("100%"); // 已读=100%
		// 百分比文本同步
		const txts = axis.querySelectorAll(".vc-rc-tl-prog-txt");
		expect((txts[0] as HTMLElement).textContent).toBe("40%");
		expect((txts[1] as HTMLElement).textContent).toBe("100%");
	});

	it("无进度（未标记且未读）的笔记不显示进度条", () => {
		const v = mkView();
		const axis = document.createElement("div");
		v.renderTimelineRow(axis, mkItem({ name: "未读未标", status: "未读", progress: 0 }));
		expect(axis.querySelectorAll(".vc-rc-tl-prog-fill").length).toBe(0);
	});
});
