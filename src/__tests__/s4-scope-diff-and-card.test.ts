import * as fs from "fs";
import * as path from "path";

/**
 * S4 收官护栏（2026-10-29）：仓库 diff / 变动列表 / 变动浏览器卡片。
 *
 * BH-12 变动列表加「月份切换」与「全局展开/折叠」
 *      原批注：「仓库diff优化建议增加月份和可以全局展开折叠」
 * BH-13 点文件后的模态页按钮收敛 —— 确认对象就是 FileHistoryModal，
 *      已随 BH-06（`d673b0f`）从 10 颗可见按钮收敛到 6 个，故这里只锁「菜单已接入」。
 * BH-14 仓库 diff 模态打磨 —— 把 TS 里拼字符串的内联 style 收回 CSS，导航栏窄屏换行。
 * BX-11 变动浏览器卡片信息分层 —— 7 个信息点从 3 行压到 2 行，
 *      主行只留「文件名 + 增删数字」，徽标下沉第二行小字。
 */
const css = fs.readFileSync(path.join(__dirname, "..", "styles.css"), "utf8");
const scopeSrc = fs.readFileSync(
	path.join(__dirname, "..", "ui", "scope-diff-modal.ts"),
	"utf8",
);
const repoDiffSrc = fs.readFileSync(path.join(__dirname, "..", "ui", "repo-diff.ts"), "utf8");
const explorerSrc = fs.readFileSync(
	path.join(__dirname, "..", "views", "changelog-explorer-view.ts"),
	"utf8",
);
const fhSrc = fs.readFileSync(path.join(__dirname, "..", "ui", "file-history-modal.ts"), "utf8");

describe("BH-12 变动列表：月份切换 + 全局展开/折叠", () => {
	it("工具行提供月份输入（type=month）", () => {
		expect(/type:\s*"month"/.test(scopeSrc)).toBe(true);
		expect(/vc-scope-month/.test(scopeSrc)).toBe(true);
	});

	it("提供全局展开/折叠按钮，文案随当前状态走（不出现反向操作）", () => {
		expect(/allCollapsed \? "全部展开" : "全部折叠"/.test(scopeSrc)).toBe(true);
		expect(/vc-scope-fold/.test(scopeSrc)).toBe(true);
	});

	it("目录组可单独折叠：点标题切换 + 折叠态隐藏正文", () => {
		expect(/collapsedDirs/.test(scopeSrc)).toBe(true);
		expect(/is-collapsed/.test(scopeSrc)).toBe(true);
		expect(
			/\.vc-scope-group\.is-collapsed \.vc-scope-group-body\s*\{[^}]*display:\s*none/.test(css),
		).toBe(true);
	});

	it("工具行窄屏换行，不横向溢出（同 BH-17 教训）", () => {
		expect(/\.vc-scope-toolbar\s*\{[^}]*flex-wrap:\s*wrap/.test(css)).toBe(true);
	});

	it("切月只影响本弹窗，不改全局选中月", () => {
		expect(/this\.month = v/.test(scopeSrc)).toBe(true);
		expect(/setMonth/.test(scopeSrc)).toBe(false);
	});
});

describe("BX-11 变动浏览器卡片压成 2 行", () => {
	it("主行行尾有增删数字（vc-tree-delta-inline）", () => {
		expect(/vc-tree-delta-inline/.test(explorerSrc)).toBe(true);
		expect(/\.vc-tree-delta-inline\s*\{[^}]*white-space:\s*nowrap/.test(css)).toBe(true);
	});

	it("徽标簇下沉到第二行（badges-inline 取消右推）", () => {
		expect(/vc-tree-badges-inline/.test(explorerSrc)).toBe(true);
		expect(/\.vc-tree-badges-inline\s*\{[^}]*margin-left:\s*0/.test(css)).toBe(true);
	});

	it("第二行横向排列、窄屏自动换行", () => {
		expect(
			/\.vc-tree-row\.file \.vc-tree-stats\s*\{[^}]*flex-wrap:\s*wrap/.test(css),
		).toBe(true);
	});
});

describe("BH-14 仓库 diff 模态不再用内联样式", () => {
	it("TS 里不再拼 style 属性，也不直接改 style.display", () => {
		expect(/setAttribute\("style"/.test(repoDiffSrc)).toBe(false);
		expect(/\.style\.display/.test(repoDiffSrc)).toBe(false);
	});

	it("说明文字 / 重算按钮 / 日期输入隐藏态都走 class", () => {
		expect(/\.vc-repo-diff-desc\s*\{[^}]*font-size:\s*var\(--vc-fs-md\)/.test(css)).toBe(
			true,
		);
		expect(/\.vc-repo-diff-run\s*\{[^}]*margin-left/.test(css)).toBe(true);
		expect(/\.vc-repo-diff-date\.is-hidden\s*\{\s*display:\s*none/.test(css)).toBe(true);
	});

	it("差异导航栏窄屏允许换行", () => {
		expect(/\.vc-diff-nav\s*\{[^}]*flex-wrap:\s*wrap/.test(css)).toBe(true);
	});
});

describe("BH-13 点文件后的模态页按钮已收敛", () => {
	it("低频与危险动作收进「⋯」菜单（BH-06 已落地，这里防回流）", () => {
		expect(/openMoreMenu\(/.test(fhSrc)).toBe(true);
		expect(/vc-more-btn/.test(fhSrc)).toBe(true);
	});
});
