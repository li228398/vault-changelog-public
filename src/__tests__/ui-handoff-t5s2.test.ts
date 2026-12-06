/**
 * UI 审查交接包 T5 S2 按钮归位护栏（2026-11-28）。
 * 文档划线：复制从同形态胶囊降级为无框文字按钮。
 * （高亮块侧边栏的测试在 build-config/test/ui-handoff-t5s2.test.ts）
 */
import * as fs from "fs";
import * as path from "path";

const view = fs.readFileSync(
	path.join(__dirname, "..", "views", "underline-view.ts"), "utf8");
const css = fs.readFileSync(
	path.join(__dirname, "..", "styles.css"), "utf8");

describe("T5 S2 文档划线：复制按钮与模式切换分角色", () => {
	test("复制按钮用 quiet class，不再和模式切换同形态", () => {
		expect(view).toMatch(/cls:\s*"vc-ul-quiet vc-ul-copyall"/);
		expect(view).not.toMatch(/cls:\s*"vc-ul-mode vc-ul-copyall"/);
	});

	test("模式切换仍是胶囊；全局展开 / 收起已改纯图标钮（2026-12-02 任务③）", () => {
		expect(view).toMatch(/cls:\s*"vc-ul-mode"/);
		expect(view).toMatch(/iconBtn\(tools,\s*ICON_EXPAND_ALL/);
		expect(view).toMatch(/iconBtn\(tools,\s*ICON_COLLAPSE_ALL/);
		// 文字胶囊版不能再回来（两颗按钮各占 60px，窄栏放不下）
		expect(view).not.toMatch(/"vc-ul-mode vc-ul-expandall"/);
	});

	test("quiet 样式为无框文字 + hover 淡底，与胶囊区分", () => {
		expect(css).toMatch(/\.vc-ul-quiet\s*\{[^}]*border:\s*0/);
		expect(css).toMatch(/\.vc-ul-quiet:hover\s*\{[^}]*background:\s*var\(--background-modifier-hover\)/);
	});
});
