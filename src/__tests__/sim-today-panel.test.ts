/**
 * @jest-environment jsdom
 */
/**
 * 「今天」总入口 · 渲染契约（2026-11-18 初版 / 2026-11-20 增灵魂层）
 * renderTodayPanel 是纯渲染（拿 TodayResult），mock app 只需 isConnected/vault/workspace。
 * 守住「版式即推演」：封面 → 今日一题 → 体温 → 清单 → 出口，与纯逻辑的分层一一对应。
 */
import { polyfillDom } from "./_sim-dom";
import { renderTodayPanel } from "../ui/today-panel";
import { aggregateToday, type TodayInput } from "../core/today-aggregate";

polyfillDom();

const app: any = {
	vault: { getAbstractFileByPath: () => null },
	workspace: { getLeaf: () => ({ openFile: jest.fn() }) },
};

const input = (): TodayInput => ({
	today: "2026-11-18",
	hour: 14,
	tasks: [
		{ key: "a", kind: "todo", path: "笔记/a.md", title: "交稿", due: "2026-11-15", overdue: true, line: 3 },
		{ key: "b", kind: "plan", path: "", title: "读完三体", due: "2026-11-18", remain: 2, remainDays: 0 },
		{ key: "c", kind: "capture", path: "收件箱/x.md", title: "待分流笔记" },
	],
	changes: [{ path: "笔记/大改.md", status: "modified", netWords: 120 }],
	links: [{ path: "a.md", line: 1, title: "星标块", subtitle: "星标高亮块", kind: "star" }],
	recent: Array.from({ length: 14 }, (_, i) => ({
		day: `2026-11-${String(i + 5).padStart(2, "0")}`,
		netWords: i * 10,
		changes: i > 0 ? 1 : 0,
	})),
	prevNetTotal: 600,
	vaultNotes: 1734,
	staleNotes: 312,
});

describe("「今天」面板渲染", () => {
	it("封面 → 今日一题 → 体温 → 近来 → 四段清单，顺序即推演", () => {
		const el = renderTodayPanel(aggregateToday(input()), app);
		expect(el.classList.contains("vc-today-panel")).toBe(true);

		const line = el.querySelector(".vc-today-cover-line") as HTMLElement;
		expect(line.textContent).toContain("已经过期");

		const order = Array.from(el.children).map((c) => (c as HTMLElement).className);
		expect(order[0]).toContain("vc-today-cover");
		expect(order[1]).toContain("vc-today-focus");
		expect(order[2]).toContain("vc-today-vitals");
		expect(order[3]).toContain("vc-today-recent");
		expect(order[4]).toContain("vc-today-sections");

		const sections = el.querySelectorAll(".vc-today-section");
		expect(sections.length).toBe(4);
		expect((sections[0] as HTMLElement).className).toContain("vc-today-section-urgent");
		expect((sections[1] as HTMLElement).className).toContain("vc-today-section-changes");
		expect((sections[2] as HTMLElement).className).toContain("vc-today-section-links");
		expect((sections[3] as HTMLElement).className).toContain("vc-today-section-later");
	});

	it("今日一题给出判断与依据，而不是又一条清单", () => {
		const el = renderTodayPanel(aggregateToday(input()), app);
		const focus = el.querySelector(".vc-today-focus") as HTMLElement;
		expect(focus).not.toBeNull();
		expect(focus.dataset.kind).toBe("overdue");
		expect((focus.querySelector(".vc-today-focus-title") as HTMLElement).textContent).toBe("交稿");
		expect((focus.querySelector(".vc-today-focus-reason") as HTMLElement).textContent).toContain("逾期");
		expect((focus.querySelector(".vc-today-focus-cta") as HTMLElement).textContent).toBe("现在去做");
	});

	it("多件候选时可「换一件」轮换判断", () => {
		const el = renderTodayPanel(aggregateToday(input()), app);
		const swap = el.querySelector(".vc-today-focus-swap") as HTMLElement;
		expect(swap).not.toBeNull();
		swap.click();
		expect((el.querySelector(".vc-today-focus-title") as HTMLElement).textContent).toBe("读完三体");
	});

	it("体温格显示今天写了多少字", () => {
		const el = renderTodayPanel(aggregateToday(input()), app);
		const vitals = el.querySelectorAll(".vc-today-vital");
		expect(vitals.length).toBeGreaterThan(0);
		expect((vitals[0] as HTMLElement).textContent).toContain("120 字");
		expect((vitals[0] as HTMLElement).textContent).toContain("今天写了");
	});

	it("「近来」画 14 根柱，今天那根高亮，并给出全库坐标", () => {
		const el = renderTodayPanel(aggregateToday(input()), app);
		const bars = el.querySelectorAll(".vc-today-spark-bar");
		expect(bars.length).toBe(14);
		expect((bars[bars.length - 1] as HTMLElement).classList.contains("is-today")).toBe(true);
		expect((el.querySelector(".vc-today-recent-sub") as HTMLElement).textContent).toContain("全库 1,734 篇");
		expect((el.querySelector(".vc-today-recent-line") as HTMLElement).textContent).toContain("近两周写了");
	});

	it("每行可点击跳转（role/button + tabIndex）", () => {
		const el = renderTodayPanel(aggregateToday(input()), app);
		const rows = el.querySelectorAll(".vc-today-row");
		expect(rows.length).toBeGreaterThan(0);
		for (const r of Array.from(rows)) {
			expect(r.getAttribute("role")).toBe("button");
			expect((r as HTMLElement).tabIndex).toBe(0);
		}
	});

	it("注入出口后才渲染「今天到此为止」，避免空按钮", () => {
		const plain = renderTodayPanel(aggregateToday(input()), app);
		expect(plain.querySelector(".vc-today-foot")).toBeNull();

		const onOpenReport = jest.fn();
		const withExit = renderTodayPanel(aggregateToday(input()), app, { onOpenReport });
		const btn = withExit.querySelector(".vc-today-foot-btn") as HTMLElement;
		expect(btn).not.toBeNull();
		btn.click();
		expect(onOpenReport).toHaveBeenCalledTimes(1);
	});

	it("空结果给引导文案，不渲染空段落与假焦点", () => {
		const el = renderTodayPanel(aggregateToday({ today: "2026-11-18", tasks: [], changes: [], links: [] }), app);
		expect(el.querySelector(".vc-today-blank")).not.toBeNull();
		expect(el.querySelector(".vc-today-focus")).toBeNull();
		expect(el.querySelectorAll(".vc-today-section").length).toBe(0);
	});
});
