// P2 收尾护栏（2026-11-14）：设置 tab 落盘 / 搜索计数 / 移动端关闭键 40×40。
// 这三项都是「入口有没有接上」的契约：逻辑本身在 display() 与 CSS 里，
// 真渲染与移动端点按留实机验收（见待验收清单）。
import * as fs from "fs";
import * as path from "path";

const ROOT = path.join(__dirname, "..");
const read = (rel: string): string =>
	fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
const settings = read("settings.ts");
const css = read("styles.css");

describe("P2 · 设置页当前分区真的落盘", () => {
	it("类型有字段、display 会读、切换统一走 selectTab 写回并触发保存", () => {
		expect(settings).toContain("settingsTab?: string;");
		expect(settings).toContain('this.plugin.settings.settingsTab ?? "track"');
		// 2.0 批 2（2026-11-17）起不再有「点 tab 一处、搜索态一处」两份写回：
		// 一级组、二级分区、退出搜索全部收敛到 selectTab，写回只剩一处 —— 漏写不可能再发生，
		// 所以这里从 toBe(2) 收到 toBe(1)，并额外锁住那个唯一入口存在。
		expect(settings.split("this.plugin.settings.settingsTab = t.key;").length - 1).toBe(1);
		expect(settings).toContain("const selectTab = (t: { key: string }) => {");
		expect(settings.split("void this.plugin.saveSettings();").length - 1).toBeGreaterThanOrEqual(2);
	});
});

describe("P2 · 搜索命中数只数可见设置项", () => {
	it("不把 .vc-subsection 分组容器当一项，也不数被隐藏容器里的子项", () => {
		expect(settings).toContain(
			'el.matches(".setting-item") && !el.closest(".vc-subsection.is-search-miss")',
		);
	});
});

describe("P2 · 移动端关闭键是 40×40 方形", () => {
	it("640px 断点内宽高同时锁 40，且只作用在本插件模态上", () => {
		const block = css.slice(css.lastIndexOf("@media (max-width: 640px)"));
		expect(block).toContain(":has(.vc-shell)");
		expect(block).toContain("width: 40px !important");
		expect(block).toContain("height: 40px !important");
	});
});
