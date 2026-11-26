/**
 * @jest-environment jsdom
 */

/**
 * 时光回廊 · 史记三件套的渲染契约（views/corridor-story.ts）
 *
 * 锁的是"点得动、读得懂"：
 *  - 三块面板各有一个标题，顺序是 时间轴 → 集中度 → 休眠带（先叙事，再看数字）
 *  - 轴上点的个数 = 节拍个数；点/清单项都把「跳到哪个月」交给调用方
 *  - 集中度的大数字与分布条宽度同源（不能数字写 78%、条画 30%）
 *  - 空数据降级成一句人话，不抛错、不留空壳
 *  - VC-28（2026-11-13）：跳转附带来源 label，供月视图显示「来自时光回廊」提示条
 */

import { polyfillDom } from "./_sim-dom";
import { renderStoryPanels } from "../views/corridor-story";
import type { Beat, Concentration, Freshness } from "../core/chronicle-story";

polyfillDom();

function mount(data: { beats: Beat[]; concentration: Concentration; freshness: Freshness }) {
	const host = document.createElement("div");
	const jumps: Array<{ dayKey?: string; monthKey?: string }> = [];
	renderStoryPanels(host, data, (j) => jumps.push(j));
	return { host, jumps };
}

const beat = (over: Partial<Beat> = {}): Beat => ({
	kind: "burst",
	at: Date.UTC(2026, 2, 14),
	label: "03-08~03-14",
	sentence: "03-08 起的一周，42 条记录：动了 12 篇、新建 3 篇",
	weight: 44,
	count: 42,
	dayKey: "2026-03-14",
	...over,
});

const concentration = (over: Partial<Concentration> = {}): Concentration => ({
	totalFiles: 230,
	topPct: 10,
	topFiles: 23,
	topShare: 0.78,
	concentrated: true,
	sentence: "你以为在维护一个库，其实只在维护这 23 篇。",
	...over,
});

const freshness = (over: Partial<Freshness> = {}): Freshness => ({
	months: [
		{ key: "2026-01", fresh: 12, revisit: 3, dormant: 5, total: 20 },
		{ key: "2026-02", fresh: 4, revisit: 6, dormant: 10, total: 20 },
	],
	delta: 0.02,
	trend: "flat",
	sentence: "大体持平：最近 3 个月约 50% 的笔记处于休眠，收料与回访大致平衡。",
	insufficient: false,
	...over,
});

describe("时光回廊 · 史记三件套渲染", () => {
	it("三块面板都在，标题顺序是 时间轴 → 集中度 → 休眠带", () => {
		const { host } = mount({ beats: [beat()], concentration: concentration(), freshness: freshness() });
		const titles = Array.from(host.querySelectorAll(".vc-story-title")).map((e) => e.textContent ?? "");
		expect(titles.length).toBe(3);
		expect(titles[0]).toContain("史记");
		expect(titles[1]).toContain("集中度");
		expect(titles[2]).toContain("新鲜");
	});

	it("轴上点数 = 节拍数；每个点都带一句人话（title 兜底）", () => {
		const beats = [
			beat(),
			beat({ kind: "silent", label: "2026-05", sentence: "2026-05 整月没有动过仓库", monthKey: "2026-05", dayKey: undefined, at: Date.UTC(2026, 4, 1) }),
			beat({ kind: "bigday", label: "06-14", sentence: "06-14 一天动了 9 篇，是平常的 3 倍", at: Date.UTC(2026, 5, 14) }),
		];
		const { host } = mount({ beats, concentration: concentration(), freshness: freshness() });
		expect(host.querySelectorAll(".vc-story-dot").length).toBe(3);
		const dots = Array.from(host.querySelectorAll(".vc-story-dot")) as HTMLElement[];
		expect(dots[0].className).toContain("is-burst");
		expect(dots[1].className).toContain("is-silent");
		expect(dots[2].className).toContain("is-bigday");
		for (const d of dots) expect(d.title.length).toBeGreaterThan(6);
	});

	it("点清单项把「跳到哪」交给调用方（月优先，其次日）", () => {
		const beats = [beat(), beat({ kind: "silent", label: "2026-05", monthKey: "2026-05", dayKey: undefined, at: Date.UTC(2026, 4, 1) })];
		const { host, jumps } = mount({ beats, concentration: concentration(), freshness: freshness() });
		const items = Array.from(host.querySelectorAll(".vc-story-item")) as HTMLElement[];
		expect(items.length).toBe(2);
		items[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));
		items[1].dispatchEvent(new MouseEvent("click", { bubbles: true }));
		expect(jumps[0]).toEqual({ dayKey: "2026-03-14", monthKey: undefined, label: "爆发周 03-08~03-14" });
		expect(jumps[1]).toEqual({ dayKey: undefined, monthKey: "2026-05", label: "沉默月 2026-05" });
	});

	it("集中度：大数字与分布条同源（78% 就是 78% 宽）", () => {
		const { host } = mount({ beats: [beat()], concentration: concentration(), freshness: freshness() });
		const big = host.querySelector(".vc-story-big") as HTMLElement;
		expect(big.textContent).toBe("78%");
		expect(big.className).toContain("is-hot");
		const top = host.querySelector(".vc-story-bar-top") as HTMLElement;
		expect(top.style.width).toBe("78%");
		// 结论必须说清"这 23 篇"，而不是只丢一个百分比
		expect(host.textContent).toContain("23 篇");
	});

	it("休眠带：每月一行三段、图例三项、结论照搬（变厚时标红）", () => {
		const { host } = mount({
			beats: [beat()],
			concentration: concentration(),
			freshness: freshness({ trend: "thicker", sentence: "休眠带在变厚：最近 3 个月约 50% 的笔记没被碰过。" }),
		});
		expect(host.querySelectorAll(".vc-fresh-row").length).toBe(2);
		expect(host.querySelectorAll(".vc-story-legend-item").length).toBe(3);
		const row = host.querySelector(".vc-fresh-row") as HTMLElement;
		expect(row.querySelectorAll(".vc-fresh-seg").length).toBe(3);
		const say = Array.from(host.querySelectorAll(".vc-story-say")).map((e) => e.className).join(" ");
		expect(say).toContain("is-warn");
	});

	it("空数据：三块都降级成一句人话，不抛错也不留空壳", () => {
		const { host } = mount({
			beats: [],
			concentration: { totalFiles: 0, topPct: 10, topFiles: 0, topShare: 0, concentrated: false, sentence: "账本里还没有能统计改动的文件。" },
			freshness: { months: [], delta: 0, trend: "flat", sentence: "账本里还没有带文件的记录。", insufficient: true },
		});
		expect(host.querySelectorAll(".vc-story-empty").length).toBeGreaterThanOrEqual(3);
		expect(host.querySelectorAll(".vc-story-item").length).toBe(0);
		expect(host.querySelectorAll(".vc-fresh-row").length).toBe(0);
	});
});
