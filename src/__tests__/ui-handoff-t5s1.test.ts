/**
 * UI 审查交接包 T5 S1 可见性护栏（2026-11-28）。
 * 阅读日历筛选 chip 把口径（当天/全库）从 title 提到按钮文字，手机无 hover 也能看懂。
 */
import * as fs from "fs";
import * as path from "path";

const code = fs.readFileSync(
	path.join(__dirname, "..", "views", "reading-calendar-view.ts"), "utf8");

describe("T5 S1 阅读日历筛选口径可见性", () => {
	test("四个筛选 chip 都带范围口径（当天/全库）", () => {
		expect(code).toContain('label: "全部 · 当天"');
		expect(code).toContain('label: "在读 · 全库"');
		expect(code).toContain('label: "已完成 · 全库"');
		expect(code).toContain('label: "逾期 · 全库"');
	});

	test("完整 tip 说明仍保留在 title（桌面 hover 可看详情）", () => {
		expect(code).toContain('筛选：${curFilter.label} —— ${curFilter.tip}');
	});

	test("按钮文字直接用 label（范围已进按钮，不再只有裸标签）", () => {
		// V4：⇄ 换 lucide 图标后，口径文字走独立 span
		expect(code).toContain('cls: "vc-rc-chip-label", text: curFilter.label');
		expect(code).toContain('"arrow-left-right"');
	});

	test("时间线副标题口径未被误改", () => {
		expect(code).toContain('"在读（全库）"');
		expect(code).toContain('"已完成（全库）"');
	});
});
