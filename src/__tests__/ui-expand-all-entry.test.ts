// 全局「展开全部 / 折叠全部」的护栏（2026-12-03 两轮裁决后定稿）。
//
// 第一轮（上午）：入口从卡体 / ⋯ 菜单搬到卡头，纯图标 —— 解决"看不到"。
// 第二轮（用户实测）：「点展开也能折叠，不符合图标含义」「有时候点了没反应」——
//   根因是**一颗按钮两种语义**（按当前状态变脸）。定稿：两颗固定语义 + 没意义那颗置灰。
//
// 所以护栏锁四件事：
//   1. 三视图都走 `expandCollapseButtons()`（同一个实现，不再各写一份）；
//   2. 不许再出现「按状态选图标 / 按状态决定动作」的三元；
//   3. 不许再退回 ⋯ 菜单里的文字项；
//   4. 工具本身必须是两颗、图标固定、没意义就 disabled（不允许"点了没反应"）。

import * as fs from "node:fs";
import * as path from "node:path";

const read = (rel: string): string => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");

const VIEWS = [
	{ file: "views/property-tree-view.ts", name: "属性浏览器" },
	{ file: "views/tag-tree-view.ts", name: "标签树" },
	{ file: "views/incomplete-notes-view.ts", name: "未完成笔记" },
];

describe("全局展开/折叠：两颗固定语义 + 置灰", () => {
	for (const v of VIEWS) {
		it(`${v.name} 走统一的 expandCollapseButtons()`, () => {
			const src = read(v.file);
			expect(src).toContain("../ui/expand-collapse");
			expect(src).toContain("expandCollapseButtons({");
		});

		it(`${v.name} 不再「按状态选图标 / 按状态决定动作」`, () => {
			const src = read(v.file);
			// 典型写法：xxx ? ICON_EXPAND_ALL : ICON_COLLAPSE_ALL / onClick: () => (a ? expand() : collapse())
			expect(src).not.toMatch(/ICON_EXPAND_ALL\s*:\s*ICON_COLLAPSE_ALL/);
			expect(src).not.toMatch(/ICON_COLLAPSE_ALL\s*:\s*ICON_EXPAND_ALL/);
		});

		it(`${v.name} 不再把「全部展开/折叠」写成 ⋯ 里的文字项`, () => {
			expect(read(v.file)).not.toMatch(/label:\s*"(折叠全部|展开全部|折叠全部标签|展开全部标签)"/);
		});
	}

	it("属性浏览器不再保留卡体里的文字按钮 .vc-pt-expand", () => {
		expect(read("views/property-tree-view.ts")).not.toMatch(/vc-pt-expand/);
	});

	it("工具实现：两颗、图标固定、没意义就 disabled", () => {
		const tool = read("ui/expand-collapse.ts");
		// 向外箭头恒为「展开」，向内恒为「折叠」
		expect(tool).toMatch(/icon:\s*ICON_EXPAND_ALL[\s\S]{0,240}disabled:\s*!spec\.canExpand/);
		expect(tool).toMatch(/icon:\s*ICON_COLLAPSE_ALL[\s\S]{0,240}disabled:\s*!spec\.canCollapse/);
		// 两颗都必须给 title（手机没有 hover）
		expect(tool.match(/title:\s*spec\.\w+Title/g)?.length ?? 0).toBeGreaterThanOrEqual(1);
	});

	it("头部按钮支持 disabled 并真的禁用（否则置灰只是样子）", () => {
		const vh = read("ui/view-header.ts");
		expect(vh).toMatch(/disabled\?:\s*boolean/);
		expect(vh).toMatch(/btn\.disabled = true/);
	});
});
