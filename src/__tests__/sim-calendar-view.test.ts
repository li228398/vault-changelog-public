/**
 * @jest-environment jsdom
 */

/**
 * 变动日历（CalendarView）渲染契约
 * ------------------------------------------------------------------
 * 针对用户四条反馈中的两条：
 *   1. 年视图「滚不动、看不到 9 月」→ 根容器必须自己成为滚动容器
 *      （flex:1 + min-height:0 + overflow-y:auto，缺则被 .view-content 压扁截断）
 *   2. 年视图「每个月只分配一行格子」→ 缩略月历必须是 7 列 × 多行的方块矩阵
 *      （原 grid-auto-flow:column 把整月挤成一行）
 *   3. 月视图可折叠，折叠后只保留「本周」一行（不是完全隐藏）
 *
 * 驱动方式沿用 reading-calendar-load.test.ts：Object.create(prototype) 绕过 ItemView 构造，
 * 只注入渲染所需字段，避免依赖 Obsidian 运行时的 containerEl/leaf。
 */

import { polyfillDom } from "./_sim-dom";
import { CalendarView } from "../views/calendar-view";

polyfillDom();

/** 造一个只满足渲染路径的日历视图实例。 */
function makeView(
	over: {
		year?: number;
		month?: number;
		collapsed?: boolean;
		/** 注入「某月有变动」的条目（BX-07 之后，零变动月份会被折叠，测缩略月历必须有数据）。 */
		monthEntries?: (y: number, m: number) => Array<Record<string, unknown>>;
		/** 注入文件级变更（周图 / 每日时间轴取数）。 */
		fileChanges?: (month: string) => any[];
	} = {},
): any {
	const v = Object.create(CalendarView.prototype) as any;
	const now = new Date();
	v.app = {
		vault: { adapter: {} },
	};
	v.plugin = {
		changeSource: {
			getMonthEntries: async (y: number, m: number) =>
				over.monthEntries ? over.monthEntries(y, m) : [],
			getFileChanges: async (q: any) => (over.fileChanges ? over.fileChanges(q?.month ?? "") : []),
		},
		settings: { chronicleEnabled: true },
		saveSettings: async () => {},
	};
	v.year = over.year ?? now.getFullYear();
	v.month = over.month ?? now.getMonth() + 1;
	v.mode = "month";
	v.calendarCollapsed = over.collapsed ?? false;
	v.closed = false;
	v.renderSeq = 0;
	v.renderRunning = false;
	v.yearCache = new Map();
	v.doRender = () => {}; // 规避重渲染，测试只关心当前帧 DOM
	return v;
}

const root = () => document.createElement("div");

describe("变动日历 · 月视图折叠", () => {
	it("展开态渲染整月（非空格子数 = 当月天数）", async () => {
		const v = makeView({ year: 2026, month: 9, collapsed: false });
		const r = root();
		await v.renderMonth(r);

		// 补位格现在是 .is-blank（保留边框、不再 visibility:hidden）；有日期的格子不带该 class
		const cells = r.querySelectorAll(".vc-cal-cell:not(.is-blank)");
		expect(cells.length).toBe(30); // 2026-09 共 30 天
		expect(r.textContent).toContain("2026 年 9 月");
		expect(r.textContent).not.toContain("本周");
	});

	it("统计卡 + 每格数字/条宽：总量与热力同源，条宽按本月最高日归一", async () => {
		const v = makeView({
			year: 2026,
			month: 11,
			collapsed: false,
			monthEntries: () => [
				{ date: "2026-11-01", totalChanges: 4, added: 4, modified: 0, deleted: 0, renamed: 0 },
				{ date: "2026-11-02", totalChanges: 2, added: 2, modified: 0, deleted: 0, renamed: 0 },
			],
		});
		const r = root();
		await v.renderMonth(r);

		const stats = Array.from(r.querySelectorAll(".vc-cal-stat")).map((e) => e.textContent ?? "");
		expect(stats.length).toBe(3);
		expect(stats[0]).toContain("6 处"); // 4 + 2，与格子热力同源
		expect(stats[1]).toContain("2 天"); // 活跃天数
		expect(stats[2]).toContain("4 处"); // 最高单日

		const counts = Array.from(r.querySelectorAll(".vc-cal-cell-count")).map((e) => e.textContent ?? "");
		expect(counts).toEqual(["4 处", "2 处"]);
		const bars = Array.from(r.querySelectorAll(".vc-cal-bar")) as HTMLElement[];
		expect(bars.length).toBe(2);
		expect(bars[0].style.width).toBe("100%"); // 本月最高日满宽
		expect(bars[1].style.width).toBe("50%"); // 次高日半宽
		expect(r.textContent).toContain("条宽 = 当日变动数（满宽 = 本月最高）");
	});

	it("月历最左侧有周次列：点第 2 周后，底部周图切到那周并出现按日时间轴", async () => {
		const v = makeView({
			year: 2026,
			month: 11,
			collapsed: false,
			fileChanges: () => [
				{
					path: "笔记/周二记录.md",
					timestamp: "2026-11-10T10:00:00",
					status: "added",
					netWords: 120,
					addedLines: 0,
					removedLines: 0,
				},
			],
		});
		const r = root();
		await v.renderMonth(r);

		const weeks = Array.from(r.querySelectorAll(".vc-cal-weeknum:not(.is-head)")) as HTMLElement[];
		expect(weeks.length).toBe(5); // 2026-11 共 5 行
		expect(weeks[0].textContent).toBe("第1周");
		// 默认跟随今天：只有「今天」落在 2026-11 时才会有且只有 1 个 is-current。
		// 2026-12 起跑这条必然为 0（日期腐化）—— 按真实规则断言，不再写死 >=1。
		const nowD = new Date();
		// getMonth() 是 0-based：11 月 = 10（写成 11 会把 12 月也算成「在 11 月」）
		const todayInNov = nowD.getFullYear() === 2026 && nowD.getMonth() === 10;
		expect(r.querySelectorAll(".vc-cal-weeknum.is-current").length).toBe(todayInNov ? 1 : 0);

		weeks[1].dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(v.selectedWeek).toBe("2026-11-09"); // 第 2 行的周一

		const chartHost = root();
		await v.renderWeekChart(chartHost);
		expect(chartHost.textContent).toContain("所选周变动");
		expect(chartHost.textContent).toContain("11/9 – 11/15");
		expect(chartHost.querySelector(".vc-wcc-timeline")).toBeTruthy();

		expect(chartHost.querySelectorAll(".vc-wcc-tl-row").length).toBe(1);
		expect(chartHost.textContent).toContain("周二记录.md");

		// 重渲染后再点同一周 → 清除选择，回到本周口径（用新 DOM，闭包里的 selected 才是 true）
		const r2 = root();
		await v.renderMonth(r2);
		const weeks2 = Array.from(r2.querySelectorAll(".vc-cal-weeknum:not(.is-head)")) as HTMLElement[];
		weeks2[1].dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(v.selectedWeek).toBeNull();
	});

	it("折叠态只渲染「一行 7 格」，且不多不少", async () => {
		const v = makeView({ year: 2026, month: 9, collapsed: true });
		const r = root();
		await v.renderMonth(r);

		const all = r.querySelectorAll(".vc-cal-cell");
		const filled = r.querySelectorAll(".vc-cal-cell:not(.is-blank)");
		expect(all.length).toBe(7); // 折叠后恰好一行
		expect(filled.length).toBeGreaterThanOrEqual(1);
		expect(filled.length).toBeLessThanOrEqual(7);
		// 标题点明是「本周」，避免只剩一行时误以为日历坏了
		expect(r.textContent).toContain("本周");
	});

	it("折叠态仍显示本周的日期数字（不是完全折叠成空壳）", async () => {
		const now = new Date();
		const v = makeView({ year: now.getFullYear(), month: now.getMonth() + 1, collapsed: true });
		const r = root();
		await v.renderMonth(r);
		const days = Array.from(r.querySelectorAll(".vc-cal-cell-d")).map((e) => e.textContent);
		// 当月含今天 → 锚定今天所在的那一周，今天必然在其中
		expect(days).toContain(String(now.getDate()));
	});

	it("当前月含今天：折叠行锚定今天所在周（本周日..周六）", async () => {
		const now = new Date();
		const v = makeView({ year: now.getFullYear(), month: now.getMonth() + 1, collapsed: true });
		const r = root();
		await v.renderMonth(r);
		const d = now.getDate();
		const weekFirst = d - new Date(now.getFullYear(), now.getMonth(), d).getDay();
		const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
		const expectedFrom = Math.max(1, weekFirst);
		const expectedTo = Math.min(daysInMonth, weekFirst + 6);
		const days = Array.from(r.querySelectorAll(".vc-cal-cell-d")).map((e) =>
			Number(e.textContent),
		);
		expect(days).toEqual(
			Array.from({ length: expectedTo - expectedFrom + 1 }, (_, i) => expectedFrom + i),
		);
	});

	it("折叠开关按钮存在，点击后翻转状态（▾ 收起 / ▸ 展开）", async () => {
		const v = makeView({ year: 2026, month: 9, collapsed: false });
		const r = root();
		await v.renderMonth(r);
		const btns = Array.from(r.querySelectorAll("button"));
		const toggle = btns.find((b) => (b.textContent ?? "").includes("收起"));
		expect(toggle).toBeTruthy();
		toggle!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(v.calendarCollapsed).toBe(true);

		// 折叠态下按钮文案反过来
		const v2 = makeView({ year: 2026, month: 9, collapsed: true });
		const r2 = root();
		await v2.renderMonth(r2);
		expect(
			Array.from(r2.querySelectorAll("button")).some((b) => (b.textContent ?? "").includes("展开")),
		).toBe(true);
	});

	it("格子口径：不再内联 aspect-ratio（否则宽屏被撑成巨大正方形），补位格保留边框", async () => {
		const v = makeView({ year: 2026, month: 9, collapsed: false });
		const r = root();
		await v.renderMonth(r);

		// 尺寸/布局交给 CSS（.vc-cal-month .vc-cal-cell）；内联若写 aspect-ratio:1/1，
		// 7 列各约 127px 会被强制成正方形 → 整月变成一大片方块色块。
		// 注意：jsdom 的 CSSStyleDeclaration 未实现 aspect-ratio 驼峰属性，须用 getPropertyValue。
		for (const c of Array.from(r.querySelectorAll(".vc-cal-cell"))) {
			expect((c as HTMLElement).style.getPropertyValue("aspect-ratio")).toBe("");
		}
		// 补位格：不再 visibility:hidden（会把边框一并藏掉，连续网格缺角）
		const blanks = r.querySelectorAll(".vc-cal-cell.is-blank");
		expect(blanks.length).toBe(2); // 2026-09-01 是周二 → 前置 2 格
		expect((blanks[0] as HTMLElement).style.getPropertyValue("visibility")).toBe("");
		expect((blanks[0] as HTMLElement).style.getPropertyValue("pointer-events")).toBe("none"); // 不可点
	});
});

/** 每月都注入 1 天变动，避免整月折叠（BX-07）后缩略月历不存在。 */
const withChanges = {
	monthEntries: (y: number, m: number) => [
		{
			date: `${y}-${String(m).padStart(2, "0")}-01`,
			totalChanges: 2,
			added: 1,
			modified: 1,
			deleted: 0,
		},
	],
};

describe("变动日历 · 年视图缩略月历", () => {
	// BX-07 护栏：整月零变动 → 折叠成一行，不再渲染整块缩略月历
	it("零变动月份折叠成一行（不再占一整块缩略月历）", async () => {
		const v = makeView({ year: 2026, month: 1 }); // 默认无变动
		const r = root();
		await v.renderYear(r);
		expect(r.querySelectorAll(".vc-cal-month-mini").length).toBe(0);
		expect(r.querySelectorAll(".vc-cal-month-quiet").length).toBe(12);
		expect(r.querySelectorAll(".vc-cal-month-card.is-quiet").length).toBe(12);
	});

	it("每月是 7 列多行矩阵（不是被压成一行）", async () => {
		const v = makeView({ year: 2026, month: 1, ...withChanges });
		const r = root();
		await v.renderYear(r);

		const minis = r.querySelectorAll(".vc-cal-month-mini");
		expect(minis.length).toBe(12); // 12 个月各一块
		for (const mini of Array.from(minis)) {
			const st = (mini as HTMLElement).style;
			expect(st.gridTemplateColumns).toContain("repeat(7");
			// 关键回归点：绝不能再出现 column 方向的自动流（会把整月挤成一行）
			expect(st.gridAutoFlow).toBe("row");
		}
	});

	it("缩略格数量 = 前置空位 + 当月天数（多行铺满）", async () => {
		const v = makeView({ year: 2026, month: 1, ...withChanges });
		const r = root();
		await v.renderYear(r);
		const first = new Date(2026, 0, 1).getDay(); // 2026-01-01 是周四 → 偏移 4
		const daysInJan = new Date(2026, 1, 0).getDate();
		const cellsOfFirstMonth = r.querySelectorAll(".vc-cal-month-card")[0].querySelectorAll(
			".vc-cal-mini-cell",
		);
		expect(cellsOfFirstMonth.length).toBe(first + daysInJan);
		// 多于一行：格子数 > 7 才说明真的是多行矩阵
		expect(cellsOfFirstMonth.length).toBeGreaterThan(7);
	});
});

describe("变动日历 · 切换不闪（BH-01）", () => {
	it("已有内容时再渲染：不残留骨架，内容被整体替换（离屏构建 + 一次性替换）", async () => {
		const v = makeView({
			year: 2026,
			month: 9,
			monthEntries: (y: number, m: number) => [
				{
					date: `${y}-${String(m).padStart(2, "0")}-01`,
					totalChanges: 1,
					added: 1,
					modified: 0,
					deleted: 0,
				},
			],
		});
		const r = root();
		(v as any).contentEl = r;

		v.mode = "year";
		await v.renderFrame();
		expect(r.querySelectorAll(".vc-calendar-skeleton").length).toBe(0);
		const cards = r.querySelectorAll(".vc-cal-month-card").length;
		expect(cards).toBeGreaterThan(0);

		// 再切回月视图：旧年视图内容必须被整体替换，且不残留骨架
		v.mode = "month";
		await v.renderFrame();
		expect(r.querySelectorAll(".vc-calendar-skeleton").length).toBe(0);
		expect(r.querySelectorAll(".vc-cal-month-card").length).toBe(0);
	});
});

describe("变动日历 · 滚动兜底", () => {
	it("根容器自带滚动能力（年视图 12 个月块可达）", async () => {
		const v = makeView();
		const r = root();
		(v as any).contentEl = r;
		// renderFrame 会清空并重建 root，再分派到各模式
		v.mode = "month";
		await v.renderFrame();
		expect(r.style.overflowY).toBe("auto");
		expect(r.style.minHeight).toBe("0");
		// height:100% 才是关键兜底：父层若不是 flex 容器，`flex:1 1 auto` 会失效，
		// 根容器退化成「高度=内容高度」→ 不滚动且被裁掉（用户反馈「9 月被切一半、滚不动」）。
		expect(r.style.height).toBe("100%");
		expect(r.classList.contains("vc-calendar-root")).toBe(true);
	});
});
