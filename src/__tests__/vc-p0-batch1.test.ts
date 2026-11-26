/**
 * P0 第一批护栏（2026-11-13）
 *
 * 对应机器审查挖出的四个真问题：
 *  #1 模态底栏没有移动端安全区（手机上主按钮被工具栏压）
 *  #3 暂存区「已勾选」分母含已删除项 → 点全选后永远 M<N
 *  #4 本周图表只取上月+本月 → 月末周后几天为 0
 *  #6 三处「恢复默认 / 清空」没有二次确认
 *
 * #2「两个模态双滚动」经抽查为误报：batch-reading-status 是 shell hidden + body 单滚动；
 * export-staging 是左右分栏各自滚动，属预期结构，故不在此测试。
 */

import { readFileSync } from "fs";
import path from "path";
import { weekMonthKeys } from "../ui/week-change-chart";
import { pickedStat } from "../core/staging-selection";

const SRC = path.resolve(__dirname, "..");
const read = (p: string) => readFileSync(path.join(SRC, p), "utf8").replace(/\r\n/g, "\n");

describe("P0-4 · weekMonthKeys 覆盖本周所有月份", () => {
	it("普通周只返回当月", () => {
		expect(weekMonthKeys("2026-11-13")).toEqual(["2026-11"]);
	});

	it("月末周覆盖下月（11-30 周一 ~ 12-06 周日）", () => {
		expect(weekMonthKeys("2026-11-30")).toEqual(["2026-11", "2026-12"]);
	});

	it("跨年周覆盖两年（12-28 ~ 次年 01-03）", () => {
		expect(weekMonthKeys("2026-12-31")).toEqual(["2026-12", "2027-01"]);
	});

	it("非法输入不抛错", () => {
		expect(weekMonthKeys("oops")).toEqual(["oops"]);
	});
});

describe("P0-3 · 已勾选口径不再含已删除项", () => {
	const items = [
		{ path: "a.md", status: "added" },
		{ path: "b.md", status: "modified" },
		{ path: "c.md", status: "deleted" },
	];

	it("分母只数可导出项，点全选后是 2/2 而不是 2/3", () => {
		const s = pickedStat(items, new Set(["a.md", "b.md"]));
		expect(s).toMatchObject({ picked: 2, total: 2, text: "2/2", title: "2/2" });
	});

	it("已删除项即使被 selected 也不计入", () => {
		const s = pickedStat(items, new Set(["a.md", "c.md"]));
		expect(s.picked).toBe(1);
		expect(s.text).toBe("1/2");
	});

	it("全部是已删除项时显示 —，不显示 0/0", () => {
		expect(pickedStat([{ path: "x", status: "deleted" }], new Set()).text).toBe("—");
	});

	it("缩写器仍生效", () => {
		const s = pickedStat(items, new Set(["a.md"]), (n) => `${n}w`);
		expect(s.text).toBe("1w/2w");
	});
});

describe("P0-1 · 模态底栏吃移动端安全区", () => {
	it("styles.css 给 .vc-shell-foot 叠加 env(safe-area-inset-bottom)", () => {
		const css = read("styles.css");
		expect(css).toContain(".vc-shell-foot {");
		expect(css).toContain("padding-bottom: calc(10px + env(safe-area-inset-bottom, 0px)) !important;");
		expect(css).toContain("padding-bottom: calc(8px + env(safe-area-inset-bottom, 0px)) !important;");
	});
});

describe("P0-6 · 三处重置 / 清空都有二次确认", () => {
	const s = read("settings.ts");

	it("任务中心内联日期属性恢复默认前确认", () => {
		expect(s).toContain("恢复默认属性名");
		expect(s).toContain("把「任务中心内联日期属性」恢复为默认");
	});

	it("清空手动忽略的重复片段前确认", () => {
		expect(s).toContain("清空忽略记录");
		expect(s).toContain("清空后这些片段会重新出现在重复片段视图");
	});

	it("清空搜索忽略记录前确认", () => {
		expect(s).toContain("清空搜索忽略记录");
		expect(s).toContain("清空后这些结果会重新标重");
	});
});

describe("P0-4 · 日历接线契约", () => {
	it("按 weekMonthKeys 取数，不再用 prevMonth 单点补月", () => {
		const s = read("views/calendar-view.ts");
		expect(s).toContain("weekMonthKeys(today)");
		expect(s).not.toContain("prevMonth");
	});

	it("暂存区不再用 items.length 作已勾选分母", () => {
		const s = read("views/staging-view.ts");
		expect(s).not.toContain("formatPicked(picked, this.items.length");
		expect(s).toContain("pickedStat(this.items, this.selected, fmtCount)");
	});
});
