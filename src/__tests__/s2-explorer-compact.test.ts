import * as fs from "fs";
import * as path from "path";

/**
 * BX-10 护栏（2026-10-28 · S2）：变动浏览器控件区在手机端占屏过高，列表只剩 1 张卡。
 *
 * 只锁「压缩契约」——具体像素值会随打磨微调，所以断言行为特征而不是死数字：
 *   · 月份导航降高（全局 40px → 32px）；
 *   · 工具条按钮去方框（border: none）；
 *   · 工具条单行不换行（nowrap），不再堆成一堵按钮墙。
 */
describe("BX-10 变动浏览器移动端控件区压缩", () => {
	const css = fs.readFileSync(path.join(__dirname, "..", "styles.css"), "utf8");

	it("月份导航在手机端降高", () => {
		expect(/\.vc-explorer \.vc-nav\s*\{[^}]*min-height:\s*32px/.test(css)).toBe(true);
	});

	it("工具条按钮去方框", () => {
		expect(/\.vc-explorer \.vc-tool-btn\s*\{[^}]*border:\s*none/.test(css)).toBe(true);
	});

	it("工具条单行不换行", () => {
		// BH-21 后工具条类名由 .vc-panel-toolbar 改为 .vc-explorer-tools（契约不变：单行不换行）
		expect(/\.vc-explorer \.vc-explorer-tools\s*\{[^}]*flex-wrap:\s*nowrap/.test(css)).toBe(true);
	});
});

/**
 * BH-05 护栏（2026-10-28 · S2）：按日 / 月视图日历被挤出侧边（横向溢出）。
 * 根因是 7 列用了 `repeat(7, 1fr)`——`1fr` = `minmax(auto,1fr)`，auto 下限在
 * 格子含日期数字 / 圆点时不肯收缩，整行顶出容器。必须用 `minmax(0, 1fr)`。
 */
describe("BH-05 日历网格不横向溢出", () => {
	const css = fs.readFileSync(path.join(__dirname, "..", "styles.css"), "utf8");

	it("按日日历网格用 minmax(0,1fr)", () => {
		expect(/\.vc-cal-grid\s*\{[^}]*grid-template-columns:\s*repeat\(7,\s*minmax\(0,\s*1fr\)\)/.test(css)).toBe(
			true,
		);
	});

	it("月视图网格用 minmax(0,1fr)", () => {
		expect(
			/\.vc-cal-month\s*\{[^}]*grid-template-columns:\s*repeat\(7,\s*minmax\(0,\s*1fr\)\)/.test(css),
		).toBe(true);
	});

	it("日历格子允许收缩（min-width: 0）", () => {
		expect(/\.vc-cal-cell\s*\{[^}]*min-width:\s*0/.test(css)).toBe(true);
	});
});
