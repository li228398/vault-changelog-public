/**
 * 周时间轴日期条卡片框护栏（2026-11-29）：灰度分层 + 极淡新拟态。
 * 现状是行底色与卡片背景只差 2–5/255、边框 55% 透明，边界几乎看不见。
 */
import * as fs from "fs";
import * as path from "path";

const css = fs.readFileSync(path.join(__dirname, "..", "styles.css"), "utf8");
// 同选择器在媒体查询里另有一条只改 grid-template-columns 的规则，取含 background 的主规则
const row = () => (css.match(/\.vc-wcc-tl-row\s*\{[^}]*\}/g) || []).find(r => r.includes("background:")) || "";
const chip = () => css.match(/\.vc-wcc-tl-file\s*\{[^}]*\}/)?.[0] || "";

describe("周时间轴日期条卡片框", () => {
	test("行卡片灰度比卡片深一档，边框不再几乎透明", () => {
		expect(row()).toContain("--background-secondary) 88%");
		expect(row()).toContain("--background-modifier-border) 88%");
	});

	test("极淡新拟态只一层微外阴影加一层顶部高光，不堆装饰阴影", () => {
		expect((row().match(/box-shadow\s*:/g) || []).length).toBe(1);
		expect(row()).toContain("inset 0 1px 0");
	});

	test("文件 chip 比行卡片浅一档，形成两级灰度", () => {
		expect(chip()).toContain("--background-primary) 92%");
		expect(chip()).toContain("--background-modifier-border) 78%");
	});
});
