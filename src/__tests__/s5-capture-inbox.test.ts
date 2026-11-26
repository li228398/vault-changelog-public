// S5 · 收件箱五条整改的护栏（2026-10-29）
//
//   BH-28 行改上下布局（上半文档名+信息，下半按钮）——原左右排时文档名被挤到只剩两个字
//   BX-14 行内 4 颗等宽按钮收敛为「1 主 + ⋯」
//   BX-15 搜索框独占一行（原来与按钮同排，窄屏被右边缘裁切）
//   BX-16 规则提示条压成一行（原是一整块灰底多行说明，首屏被吃掉一大截）
//   BH-29 视图内可设分流规则（不必跳设置页）
//
// 这些是「布局意图」，用真渲染量宽度成本高且易受主题影响；
// 本仓已有先例（capture-inbox-ui.test.ts）走源码/CSS 文本断言，这里沿用。
import * as fs from "fs";
import * as path from "path";

const SRC = path.join(__dirname, "..");
const VIEW = path.join(SRC, "views/capture-inbox-view.ts");
const CSS = path.join(SRC, "styles.css");
const RULES_MODAL = path.join(SRC, "ui/capture-rules-modal.ts");

function read(p: string): string {
	return fs.readFileSync(p, "utf8");
}

/** 取从 `start` 开始的 `{ ... }` 块（按大括号配平），用于只断言某段 CSS。 */
function blockAfter(css: string, selector: string): string {
	const at = css.indexOf(selector);
	if (at < 0) return "";
	const open = css.indexOf("{", at);
	if (open < 0) return "";
	let depth = 0;
	for (let i = open; i < css.length; i++) {
		if (css[i] === "{") depth++;
		else if (css[i] === "}") {
			depth--;
			if (depth === 0) return css.slice(open, i + 1);
		}
	}
	return "";
}

describe("S5 · 收件箱（BH-28 / BX-14 / BX-15 / BX-16 / BH-29）", () => {
	const view = read(VIEW);
	const css = read(CSS);
	const modal = read(RULES_MODAL);

	it("BH-28 行改上下布局：正文与操作分两段，操作在正文列内", () => {
		expect(view).toContain('cls: "vc-capture-body"');
		// acts 必须挂在 body 上（否则还是左右排）
		expect(/const acts = body\.createDiv\(\{ cls: "vc-capture-acts" \}\)/.test(view)).toBe(true);
		const bodyCss = blockAfter(css, ".vc-capture-body {");
		expect(bodyCss).toContain("flex-direction: column");
	});

	it("BX-14 行内收敛为「1 主 + ⋯」：有更多菜单，且菜单里有重构/送到/忽略", () => {
		expect(/buildMoreButton\(acts, moreItems/.test(view)).toBe(true);
		expect(view).toContain('label: "重构"');
		expect(view).toContain('label: "送到指定文件夹…"');
		expect(view).toContain('label: "放回未处理"');
		expect(view).toContain("忽略（从列表隐藏）");
		// 行内不再直接摆 4 颗次操作按钮：acts 里只允许主操作 + ⋯
		// 文件内 mkBtn 出现次数 = 各分支主按钮之和；每个分支（待处理 / 已处理 / 中转站 /
		// 待清理·空文件或待废弃 / 待清理·重复文件冗余份）各自独立成行，运行时不共存，故每行永远只有 1 颗主按钮。
		// 2026-11-02 接入「待清理」分区后新增「删除」「去重」两颗主按钮（前者对应空文件/待废弃行，后者对应重复文件冗余份行），
		// 阈值从 3 放宽到 5（每行仍只有 1 颗主按钮，护栏意图不变）。
		const actButtons = view.match(/this\.mkBtn\(acts,/g) ?? [];
		expect(actButtons.length).toBeLessThanOrEqual(5);
	});

	it("BX-15 搜索框独占一行：宽度 100% 且可收缩（不再被右边缘裁切）", () => {
		const searchCss = blockAfter(css, ".vc-capture-search {");
		expect(searchCss).toContain("width: 100%");
		expect(searchCss).toContain("min-width: 0");
		expect(searchCss).toContain("box-sizing: border-box");
		// 头部拆成三行：标题 / 搜索 / 工具
		expect(view).toContain('cls: "vc-capture-bar-row"');
		expect(css).toContain(".vc-capture-bar-row");
		const barCss = blockAfter(css, ".vc-capture-bar {");
		expect(barCss).toContain("flex-direction: column");
	});

	it("BX-16 提示条压成一行：单行省略 + 「去配置」入口，点击开规则面板", () => {
		const hintCss = blockAfter(css, ".vc-capture-hint.is-compact {");
		expect(hintCss).toContain("display: flex");
		const textCss = blockAfter(css, ".vc-capture-hint-text {");
		expect(textCss).toContain("white-space: nowrap");
		expect(textCss).toContain("text-overflow: ellipsis");
		expect(view).toContain("vc-capture-hint-act");
		expect(view).toContain("去配置 ›");
	});

	it("BH-29 视图内可设分流规则：⋯ 里有「分流规则…」并打开规则面板", () => {
		expect(view).toContain('label: "分流规则…"');
		expect(view).toContain("new CaptureRulesModal(");
		expect(modal).toContain("class CaptureRulesModal extends ModalShell");
		// 规则编辑仍走同一个编辑器，不另起一套校验
		expect(modal).toContain("new RuleEditorModal(");
		// 新建规则默认把范围填成收件箱，避免「留空 = 全库」误伤
		expect(modal).toContain("scopes: [this.boxRoot()]");
		expect(modal).toContain("recurse: true");
	});

	it("规则面板的行内操作同样只有「⋯」（不重复 BX-14 的错）", () => {
		expect(modal).toContain("this.moreButton(acts");
		// 行内不再摆上移/下移/删除三颗方框按钮
		expect(modal).not.toContain('iconBtn("arrow-up"');
	});
});
