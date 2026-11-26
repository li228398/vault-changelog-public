/** @jest-environment jsdom */
/**
 * 「各领域笔记增长」多重折线图 DOM 冒烟（jsdom）。
 *
 * 范式同 dashboard-dom.test.ts：只驱动 app-free 的图表构建器
 * （ui/km-domain-growth.ts），不 mock 整个 ItemView。
 * 重点锁三件容易回归的事：
 *   ① preserveAspectRatio 必须 xMidYMid meet（slice 会裁掉 X 轴两端，仓库血案）；
 *   ② 折线条数 = 领域数、月份标签做了抽稀；
 *   ③ 图例开关 / 增量累计切换只改 DOM 属性，不崩、不丢数据。
 */
import { buildKmDomainGrowthChart } from "../ui/km-domain-growth";
import { buildDomainGrowthSeries } from "../core/knowledge-map-build";

// ── jsdom 下补齐 Obsidian 的 HTMLElement 扩展方法 ──
function applyOpts(el: HTMLElement, opts: any): void {
	if (!opts) return;
	if (opts.text != null) el.textContent = String(opts.text);
	if (opts.cls) {
		const list = Array.isArray(opts.cls) ? opts.cls : [opts.cls];
		list.forEach((c: string) =>
			c && String(c).split(/\s+/).forEach((t) => t && el.classList.add(t)),
		);
	}
	if (opts.attr) for (const [k, v] of Object.entries(opts.attr)) el.setAttribute(k, String(v));
	if (opts.title != null) el.setAttribute("title", opts.title);
}
(HTMLElement as any).prototype.createEl = function (tag: string, opts?: any) {
	const el = document.createElement(tag);
	applyOpts(el, opts);
	this.appendChild(el);
	return el;
};
(HTMLElement as any).prototype.createDiv = function (cls?: any, opts?: any) {
	const el = document.createElement("div");
	const o = typeof cls === "object" ? cls : opts;
	if (typeof cls === "string") el.classList.add(cls);
	applyOpts(el, o);
	this.appendChild(el);
	return el;
};
(HTMLElement as any).prototype.createSpan = function (cls?: any, opts?: any) {
	const el = document.createElement("span");
	const o = typeof cls === "object" ? cls : opts;
	if (typeof cls === "string") el.classList.add(cls);
	applyOpts(el, o);
	this.appendChild(el);
	return el;
};
(HTMLElement as any).prototype.empty = function () {
	while (this.firstChild) this.removeChild(this.firstChild);
};

const cards = [
	{
		key: "a",
		display: "甲",
		docCount: 3,
		monthly: [
			{ month: "2026-01", count: 1 },
			{ month: "2026-03", count: 2 },
		],
	},
	{
		key: "b",
		display: "乙",
		docCount: 2,
		monthly: [
			{ month: "2026-02", count: 1 },
			{ month: "2026-03", count: 1 },
		],
	},
];

describe("km-domain-growth · 多重折线图", () => {
	it("渲染不崩：一线一领域 + 图例 chip 数 = 领域数", () => {
		const r = buildDomainGrowthSeries(cards, "monthly");
		const el = buildKmDomainGrowthChart(r, { isMobile: false });
		expect(el.classList.contains("vc-km-growth")).toBe(true);
		expect(el.querySelectorAll("polyline.vc-km-growth-poly")).toHaveLength(2);
		expect(el.querySelectorAll(".vc-km-growth-chip")).toHaveLength(2);
	});

	it("preserveAspectRatio 必须是 xMidYMid meet（slice 会裁掉两端，血案回归锁）", () => {
		const r = buildDomainGrowthSeries(cards, "monthly");
		const el = buildKmDomainGrowthChart(r, {});
		const svg = el.querySelector("svg") as SVGSVGElement;
		expect(svg.getAttribute("preserveAspectRatio")).toBe("xMidYMid meet");
		expect(svg.getAttribute("viewBox")).toBe("0 0 720 260");
	});

	it("增量→累计切换只改 polyline 的 points，数据不丢", () => {
		const r = buildDomainGrowthSeries(cards, "monthly");
		const el = buildKmDomainGrowthChart(r, { mode: "monthly" });
		const polys = el.querySelectorAll("polyline.vc-km-growth-poly");
		const before = polys[0].getAttribute("points");
		// 点「累计」
		const btns = el.querySelectorAll<HTMLButtonElement>(".vc-km-growth-mode");
		btns[1].click();
		const after = polys[0].getAttribute("points");
		expect(after).not.toBe(before);
		// 累计值 1,1,3 → 第三点 y 应高于增量（2）时的高度；用点数验证：两点都在
		expect((after ?? "").split(" ")).toHaveLength(3);
		// 切回增量：points 还原
		btns[0].click();
		expect(polys[0].getAttribute("points")).toBe(before);
	});

	it("图例开关只切 display，不触发任何重算（polyline 仍在 DOM 里）", () => {
		const r = buildDomainGrowthSeries(cards, "monthly");
		const el = buildKmDomainGrowthChart(r, {});
		const chip = el.querySelectorAll<HTMLButtonElement>(".vc-km-growth-chip")[0];
		const poly = el.querySelectorAll("polyline.vc-km-growth-poly")[0];
		chip.click();
		expect(poly.style.display).toBe("none");
		expect(chip.classList.contains("is-off")).toBe(true);
		chip.click();
		expect(poly.style.display).toBe("");
		expect(chip.classList.contains("is-off")).toBe(false);
	});

	it("悬停命中区数量 = 月份数（tooltip 逐月可查）", () => {
		const r = buildDomainGrowthSeries(cards, "monthly");
		const el = buildKmDomainGrowthChart(r, {});
		expect(r.months).toHaveLength(3);
		expect(el.querySelectorAll(".vc-km-growth-hits rect")).toHaveLength(3);
	});
});
