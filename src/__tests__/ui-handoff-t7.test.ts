/**
 * UI 审查交接包 T7 视觉减法护栏（2026-11-29）。
 * 书架装饰性 drop shadow 删除；语义阴影（focus 环/计划格发光/危险按钮）保留。
 */
import * as fs from "fs";
import * as path from "path";

const css = fs.readFileSync(path.join(__dirname, "..", "styles.css"), "utf8");
const region = (() => {
  const lines = css.split(/\r?\n/);
  const s = lines.findIndex(l => l.includes("书架视图 — 全局样式"));
  return lines.slice(s, s + 550).join("\n");
})();

describe("T7 书架装饰阴影减法", () => {
	test("书卡常态与 hover 的装饰 drop shadow 已删", () => {
		const bookRow = region.match(/\.vc-book-row\s*\{[^}]*\}/)?.[0] || "";
		expect(bookRow).not.toMatch(/box-shadow\s*:\s*0 1px 5px rgba\(0,0,0/);
		const hover = region.match(/\.vc-book-row:hover\s*\{[^}]*\}/)?.[0] || "";
		expect(hover).not.toMatch(/box-shadow\s*:\s*0 3px 12px rgba\(0,0,0/);
		expect(hover).toContain("transform: translateY(-1.5px)"); // 灵动感保留
	});

	test("统计卡装饰 drop shadow 已删", () => {
		const stat = region.match(/\.vc-bs-stat\s*\{[^}]*!important[^}]*\}/)?.[0] || "";
		expect(stat).not.toMatch(/box-shadow\s*:\s*0 1px 3px rgba\(0,0,0/);
		expect(stat).toContain("min-height: 48px"); // 尺寸未变
	});

	test("语义阴影保留：focus 环 / 计划格发光 / 危险按钮", () => {
		expect(region).toContain(".vc-bs-search:focus");
		expect(region).toMatch(/\.vc-bs-plan-cell\.on\s*\{[^}]*box-shadow[^}]*\}/);
		expect(region).toContain(".vc-card-action-btn.danger:hover");
	});
});
