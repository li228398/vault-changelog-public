/**
 * 261111 视图侧批次 E 护栏（VC-04 / 11 / 24 / 29 / 33）
 *
 * 教训延续自 220d8c7：只读源码字符串的契约测试会「假绿」——
 * 所以本文件对能跑的部分一律走真实 DOM / 纯函数，只有样式与接线才退化为契约断言。
 *
 * @jest-environment jsdom
 */

import { readFileSync } from "fs";
import path from "path";
import { gatherWeekChangeData, buildWeekChangeCard } from "../ui/week-change-chart";
import type { FileChange } from "../models";

const SRC = path.resolve(__dirname, "..");
// 源码是 CRLF，统一成 LF 再断言，避免行尾差异造成的假红
const read = (p: string) => readFileSync(path.join(SRC, p), "utf8").replace(/\r\n/g, "\n");

function fc(date: string, netWords: number, p = "a.md"): FileChange {
	return { path: p, timestamp: date + "T10:00:00", netWords } as unknown as FileChange;
}

describe("VC-29 · gatherWeekChangeData（纯函数）", () => {
	it("自然周按周一起算，rangeLabel 与 7 个点都对", () => {
		const d = gatherWeekChangeData([], "2026-11-13"); // 周五
		expect(d.points.map((p) => p.date)).toEqual([
			"2026-11-09",
			"2026-11-10",
			"2026-11-11",
			"2026-11-12",
			"2026-11-13",
			"2026-11-14",
			"2026-11-15",
		]);
		expect(d.points.map((p) => p.weekday)).toEqual(["一", "二", "三", "四", "五", "六", "日"]);
		expect(d.rangeLabel).toBe("11/9 – 11/15");
		expect(d.isEmpty).toBe(true);
	});

	it("跨月周不漏数据：11/30 与 12/02 都算进同一周", () => {
		const d = gatherWeekChangeData([fc("2026-11-30", 120), fc("2026-12-02", -40)], "2026-12-01");
		expect(d.rangeLabel).toBe("11/30 – 12/6");
		expect(d.points[0].added).toBe(120);
		expect(d.points[2].removed).toBe(40);
		expect(d.totalAdded).toBe(120);
		expect(d.totalRemoved).toBe(40);
	});

	it("增减按 netWords 正负分流，文件数按当日去重 path，周总数按整周去重", () => {
		const d = gatherWeekChangeData(
			[
				fc("2026-11-09", 80, "a.md"),
				fc("2026-11-09", 20, "a.md"), // 同日同文件重复
				fc("2026-11-09", -30, "b.md"),
				fc("2026-11-10", 10, "a.md"), // 跨日同文件，周总数仍只算 1
				fc("2026-11-08", 999, "outside.md"), // 上周日，必须被排除
			],
			"2026-11-13",
		);
		expect(d.points[0].added).toBe(100);
		expect(d.points[0].removed).toBe(30);
		expect(d.points[0].files).toBe(2);
		expect(d.totalFiles).toBe(2);
		expect(d.totalAdded).toBe(110);
		expect(d.isEmpty).toBe(false);
	});

	it("netWords 缺失按 0 处理，不产生 NaN", () => {
		const c = { path: "x.md", timestamp: "2026-11-09T10:00:00" } as unknown as FileChange;
		const d = gatherWeekChangeData([c], "2026-11-13");
		expect(d.points[0].added).toBe(0);
		expect(d.points[0].files).toBe(1);
		expect(Number.isNaN(d.totalAdded)).toBe(false);
	});
});

describe("VC-29 · buildWeekChangeCard（真实 DOM）", () => {
	it("独立卡片含双轴刻度 + 分组柱 + 四张统计卡，并预留快捷入口位", () => {
		const d = gatherWeekChangeData(
			[fc("2026-11-09", 80, "a.md"), fc("2026-11-10", -30, "b.md"), fc("2026-11-12", 50, "c.md")],
			"2026-11-13",
		);
		const card = buildWeekChangeCard(d);
		expect(card.classList.contains("vc-card")).toBe(true);
		expect(card.classList.contains("vc-wcc-card")).toBe(true);
		expect(card.querySelector(".vc-wcc-actions")).toBeTruthy();
		// 2026-11-17 重绘：折线 → 三列分组柱；不再有跨天三角，读数靠双轴刻度。
		expect(card.querySelectorAll(".vc-wcc-line-add, .vc-wcc-line-remove, .vc-wcc-bar").length).toBe(0);
		expect(card.querySelectorAll(".vc-wcc-bar-add").length).toBe(2); // 11/09 +80、11/12 +50
		expect(card.querySelectorAll(".vc-wcc-bar-remove").length).toBe(1); // 11/10 -30
		expect(card.querySelectorAll(".vc-wcc-bar-files").length).toBe(3); // 3 天有文件变动
		expect(card.querySelectorAll(".vc-wcc-grid").length).toBe(4);
		expect(card.querySelectorAll(".vc-wcc-axis").length).toBe(1);
		expect(card.querySelectorAll(".vc-wcc-ylabel").length).toBe(10); // 左右各 5 个刻度
		expect(card.querySelectorAll(".vc-wcc-xdate").length).toBe(7); // 周一..周日都有日期锚点
		expect(card.querySelectorAll(".vc-wcc-stat").length).toBe(4);
		expect(card.querySelectorAll(".vc-wcc-legend-item").length).toBe(3);
		expect(card.querySelector("svg")?.getAttribute("role")).toBe("img");
		expect(card.querySelector("svg")?.getAttribute("aria-label")).toContain("本周增加");
		expect(card.textContent).toContain("固定显示本周，不随日历月份切换");
		expect(card.textContent).toContain("+130");
		expect(card.textContent).toContain("-30");
	});

	it("空周给明确空态而不是空坐标系，但统计卡仍显示 0 而非裸文字", () => {
		const card = buildWeekChangeCard(gatherWeekChangeData([], "2026-11-13"));
		expect(card.querySelector("svg")).toBeNull();
		expect(card.textContent).toContain("本周还没有变动记录");
		expect(card.querySelectorAll(".vc-wcc-stat").length).toBe(4);
		expect(card.querySelector(".vc-wcc-actions")).toBeTruthy(); // VC-33 入口仍可用
	});
});

describe("批次 E · CSS / 源码契约", () => {
	it("VC-11 文档列表加虚线分割，且只靠 border-top 不撑高列表", () => {
		const css = read("styles.css");
		expect(css).toContain(".vc-km-file-panel .vc-km-file + .vc-km-file {");
		expect(css).toContain("border-top: 1px dashed var(--background-modifier-border);");
	});

	it("VC-24 删除线换红，且用主题感知的 --vc-red-text 而非刺眼裸色", () => {
		const css = read("styles.css");
		const delBlock = css.slice(css.indexOf(".markdown-preview-view del,"), css.indexOf("/* 删除线里的链接"));
		expect(delBlock).toContain("color: var(--vc-red-text);");
		expect(delBlock).toContain("text-decoration-color: color-mix(in srgb, var(--vc-red) 72%, transparent)");
		expect(delBlock).not.toContain("color: var(--text-faint);");
		expect(css).toContain(".vc-ul-kind-strike {\n\tcolor: var(--vc-red-text);");
	});

	it("VC-04 年度卡 2 列，窄屏不塌成 1 列", () => {
		const css = read("styles.css");
		expect(css).toContain(".vc-bs-yearcards {");
		expect(css).toContain("grid-template-columns: repeat(2, minmax(0, 1fr));");
		const bs = read("views/bookshelf-view.ts");
		expect(bs).toContain("本年度已读");
		expect(bs).toContain("本年度字数");
		expect(bs).toContain("formatWordCount(yearWords)");
	});

	it("VC-29 重绘：双轴 + 分组柱用绿/红/紫，统计卡用主题变量", () => {
		const css = read("styles.css");
		expect(css).toContain(".vc-wcc-grid { stroke: var(--background-modifier-border)");
		expect(css).toContain(".vc-wcc-bar-add { fill: var(--vc-pos); }");
		expect(css).toContain(".vc-wcc-bar-remove { fill: var(--vc-red); }");
		expect(css).toContain(".vc-wcc-bar-files { fill: var(--interactive-accent); opacity: .72; }");
		expect(css).toContain(".vc-wcc-stats {");
		expect(css).toContain("grid-template-columns: repeat(4, minmax(0, 1fr));");
		const chart = read("ui/week-change-chart.ts");
		// 三根柱同组并排，从同一 0 基线起；不再用折线连接跨天尖峰。
		expect(chart).toContain("const series: Array<[number, number, string, string]>");
		expect(chart).toContain("vc-wcc-bar-files");
		expect(chart).not.toContain("vc-wcc-line-add");
	});

	it("VC-33 从日历两步内直达当日日志与本月月报，复用现成模态不新建视图", () => {
		const cal = read("views/calendar-view.ts");
		expect(cal).toContain("await this.renderWeekChart(staging);");
		expect(cal).toContain("new ChangelogLogModal(");
		expect(cal).toContain("shortcut(\"当日日志\"");
		expect(cal).toContain("shortcut(\"本月月报\"");
		// 按钮说「本月月报」，弹窗标题不能还是「每日变动日志」
		expect(cal).toContain("\"本月变动月报\"");
		expect(cal).toContain("\"当日变动日志\"");
		const modal = read("ui/changelog-log-modal.ts");
		expect(modal).toContain("this.buildShell(this.title");
		// 图表窗口必须取真实今天，不读日历的 year/month
		expect(cal).toContain("const today = dateKey(new Date());");
	});
});
