/**
 * 文档标记（`<u>` 划线 / `~~` 删除线）样式契约
 * ------------------------------------------------------------------
 * 血案（2026-10-05，用户报「删除线在文档内还是原样式，电脑端看着也不好」）：
 * 删除线的「灰 + 半透明」降权规则只写了 `del` / `s` **元素**选择器，
 * 而 **Live Preview 里 `~~文字~~` 根本不产生 `del`/`s` 元素** —— Obsidian 给内容挂的是 class
 * （官方 app.css：`.cm-strikethrough { text-decoration: line-through }`）。
 * 于是编辑模式（桌面最常用）从头到尾没被覆盖，一直用平台默认的实色删除线；
 * 而 `<u>` 本来就是真元素，所以划线一直正常 —— 用户看到的差异就来自这里。
 *
 * 为什么用"读 CSS 文本"的方式锁：这类"选择器与真实 DOM 对不上"的问题，
 * 在 DOM 单测里造一万个 `<del>` 也照样通过（因为造出来的 DOM 本身就是错的），
 * 只有把真实 class 名写进断言才拦得住。
 *
 * 2026-11-13（VC-24）用户改口径：侧栏划线用绿色装饰，删除线换成**红色**才一眼可分。
 * 因此主色从 --text-faint 改为 --vc-red-text（主题感知，暗色不刺眼）；
 * 半透明 + 细线的「降权」意图保留，只是不再靠"变灰"实现。
 */

import * as fs from "fs";
import * as path from "path";

const css = fs.readFileSync(path.join(__dirname, "../styles.css"), "utf8");

/** 取删除线那一节的规则文本（以注释标题为锚点，向后 3000 字符足够覆盖整条规则）。 */
function strikeBlock(): string {
	const at = css.indexOf("文档删除线");
	expect(at).toBeGreaterThan(0);
	return css.slice(at, at + 3000);
}

describe("文档删除线降权规则", () => {
	it("必须覆盖 .cm-strikethrough（Live Preview 的真实 class）", () => {
		const block = strikeBlock();
		expect(block).toContain(".cm-strikethrough");
		// 且必须是出现在选择器列表里（后跟 { 之前的一小段内），不是只在注释里被提到
		expect(/\.cm-strikethrough\s*\{/.test(block)).toBe(true);
	});

	it("阅读模式两种标签都覆盖（del 与 s，不同渲染器产出不同）", () => {
		const block = strikeBlock();
		expect(block).toContain(".markdown-rendered del");
		expect(block).toContain(".markdown-rendered s");
	});

	it("VC-24：删除线换红与绿色划线区分，半透明 + 细线降权仍在", () => {
		const block = strikeBlock();
		expect(block).toContain("--vc-red-text"); // 主题感知的红，暗色不刺眼
		expect(block).toContain("var(--vc-red)"); // 删除线本体也是红
		expect(block).toContain("opacity"); // 降透明
		expect(block).toContain("text-decoration-thickness"); // 线更细
	});

	it("2026-11-17：列表卡片的删除线也要红 —— 左竖条 + 字数 chip 不再共享绿色", () => {
		const tail = css.slice(css.lastIndexOf("2026-11-17 删除线视觉纠偏"));
		expect(tail).toContain('.vc-ul-row[data-kind="strike"] { border-left-color: var(--vc-red); }');
		expect(tail).toContain('.vc-ul-row[data-kind="strike"] .vc-ul-chars {');
		expect(tail).toContain("color: var(--vc-red-text)");
		// 文档正文覆盖块必须仍在（用户明确说「文档内显示灰色半透明」也要改）
		expect(tail).toContain("text-decoration-color: var(--vc-red)");
		expect(tail).toContain("opacity: .85");
	});
});
