// 卡片工作台导航图标着色的护栏（2026-12-03）。
//
// 血案：styles.css 里 2026-11-27 就写好了一套「按 data-icon 给分区头上语义色」的规则，
// 但 setIcon() 只插 svg、不给宿主写 data-icon，于是那 20 多条选择器**一次都没命中**，
// 用户看到的就是"图标还是黑白"。这种"样式写了、选择器永远匹配不上"的死代码，
// 读 CSS 完全看不出来，只能把「必须是 navIco() 出图标」写成断言。

import * as fs from "node:fs";
import * as path from "node:path";

const src = fs.readFileSync(
	path.join(__dirname, "..", "views", "card-workspace-view.ts"),
	"utf8",
);

describe("卡片工作台：分区图标必须带 data-icon", () => {
	it("navIco() 里补了 data-icon 属性", () => {
		expect(src).toMatch(/navIco\(parent: HTMLElement, icon: string\)/);
		expect(src).toMatch(/ico\.setAttribute\("data-icon", icon\)/);
	});

	it("不许再有绕过 navIco 的分区图标（否则那些图标永远是灰的）", () => {
		expect(src).not.toMatch(/setIcon\(\s*head\.createSpan\(\{\s*cls:\s*"vc-cw-nav-ico"\s*\}\)/);
	});

	it("样式侧有对应的语义色规则（防止只改 JS 不改 CSS）", () => {
		const css = fs.readFileSync(
			path.join(__dirname, "..", "styles.css"),
			"utf8",
		);
		expect(css).toMatch(/\.vc-cw-nav-ico\[data-icon="folder"\]/);
		expect(css).toMatch(/\.vc-cw-nav-ico\[data-icon="plug"\]/);
	});
});
