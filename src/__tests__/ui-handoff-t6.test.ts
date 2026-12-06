/**
 * UI 审查交接包 T6 CSS 考古护栏（2026-11-28）。
 * 书架 .vc-bs-stat 三轮补丁 → 删除被完全覆盖的前轮，只留后轮一条。
 */
import * as fs from "fs";
import * as path from "path";

const css = fs.readFileSync(path.join(__dirname, "..", "styles.css"), "utf8");

describe("T6 书架 .vc-bs-stat 补丁去重", () => {
	test("全文件 .vc-bs-stat 基础规则只剩一条带 !important 的定义", () => {
		// 匹配以 .vc-bs-stat { 开头且整条带 !important 的规则（不含后缀 -val/-lbl 等）
		const defs = css.match(/^\.vc-bs-stat\s*\{[^}]*!important[^}]*\}/gm) || [];
		expect(defs.length).toBe(1);
	});

	test("保留的是后轮完整定义（justify-content + min-height）", () => {
		const defs = css.match(/^\.vc-bs-stat\s*\{[^}]*!important[^}]*\}/gm) || [];
		expect(defs[0]).toContain("justify-content: center !important");
		expect(defs[0]).toContain("min-height: 48px !important");
		expect(defs[0]).toContain("padding: 10px 14px !important");
	});

	test("删除处有考古注释，防未来加回重复补丁", () => {
		expect(css).toContain("T6 CSS 考古：本条 .vc-bs-stat（第一轮全局 !important）已被下方");
	});

	test("其余 !important 不动（全局对抗 Obsidian 默认仍是既有策略）", () => {
		expect(css).toContain("全局 !important 覆盖 Obsidian 默认样式");
		expect(css).toContain("补齐缺失的全局 !important 规则");
	});
});
