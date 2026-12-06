// 2026-12-02 用户反馈两件事的护栏：
//   ② 卡片工作台导航「彩色 + 线性图标」
//   ③ 全局展开 / 折叠从「⋯」放出来，但换成纯图标（文字版太占侧栏宽度）
// 都是"看不见就退回去"的样式约定，所以直接锁源码里的钩子与常量。

import * as fs from "fs";
import * as path from "path";

const read = (p: string): string => fs.readFileSync(path.join(__dirname, "..", p), "utf8");

describe("任务③：全局展开 / 折叠图标化", () => {
	test("共享图标钮：纯图标必须同时带 aria-label 与 title（手机没有 hover）", () => {
		const src = read("ui/icon-button.ts");
		expect(src).toContain('b.setAttribute("aria-label", tip)');
		expect(src).toContain("b.title = tip");
		// 三个语义固定的图标：展开 / 折叠 / 聚焦当前（与用户给的参考图一致）
		expect(src).toContain('ICON_EXPAND_ALL = "chevrons-up-down"');
		expect(src).toContain('ICON_COLLAPSE_ALL = "chevrons-down-up"');
		expect(src).toContain('ICON_FOCUS = "target"');
	});

	test("暂存区 / 变动面板 / 按日期大纲都改用图标钮，文字版已移除", () => {
		const staging = read("views/staging-view.ts");
		const panel = read("views/changelog-panel-view.ts");
		const outline = read("views/outline-by-date-view.ts");
		for (const src of [staging, panel, outline]) expect(src).toContain("iconBtn(");
		expect(staging).not.toContain('text: "全部展开"');
		expect(panel).not.toContain('"折叠全部" : "展开全部"');
		expect(outline).not.toContain("全部收起当天分组");
	});

	test("按日期大纲：折叠两颗落在第二行右端，⋯ 里不再有同一动作", () => {
		const outline = read("views/outline-by-date-view.ts");
		expect(outline).toContain("vc-obd-scope-act");
		expect(outline).toContain("vc-obd-expand-all");
		expect(outline).toContain("vc-obd-collapse-all");
		expect(outline).toContain("同一动作两个入口");
	});

	test("AI 搜索 / 划线视图也换了：从 ⋯ 放出来、各两颗图标", () => {
		const ai = read("views/ai-search-view.ts");
		expect(ai).toContain("this.setExpandAll(true)");
		expect(ai).toContain("this.setExpandAll(false)");
		// 溢出菜单里不能再留一份同一动作
		expect(ai).not.toContain('"展开 / 收起全部段落"');
		const ul = read("views/underline-view.ts");
		expect(ul).toContain('"vc-ul-expandall"');
		expect(ul).toContain('"vc-ul-collapseall"');
		expect(ul).not.toContain('text: this.allExpanded ? "全部收起" : "全部展开"');
	});

	test("命名不与「头部卡片收起/展开」混淆：一律「动作 · 对象」", () => {
		// 约定：全局动作写「全部展开 · xx」/「全部收起 · xx」，对象写清（日期分组 / 当天文件分组 /
		// 命中段落 / 标记正文）。这样和视图头部卡片的"收起头部"在字面上永不撞车。
		const files = [
			"views/staging-view.ts",
			"views/changelog-panel-view.ts",
			"views/outline-by-date-view.ts",
			"views/ai-search-view.ts",
			"views/underline-view.ts",
		];
		for (const f of files) {
			const src = read(f);
			const tips = [...src.matchAll(/iconBtn\([^)]*?"(全部[^"]+)"/g)].map((m) => m[1]);
			expect(tips.length).toBeGreaterThan(0);
			for (const t of tips) {
				expect(t).toContain(" · ");
				expect(t).not.toContain("头部");
			}
		}
	});
});

describe("任务②：卡片工作台彩色 + 线性图标", () => {
	test("按标签稳定取色，只上在叶子行（分区标题保持 muted）", () => {
		const cw = read("views/card-workspace-view.ts");
		expect(cw).toContain("private tintClassFor(label: string): string");
		expect(cw).toContain("ico.addClass(this.tintClassFor(opts.label))");
		const css = read("styles.css");
		// 用户 2026-12-02 定：4 档改 5 档（5 档正好对上「语义域」口径，再多就成彩色噪音）
		for (const n of [1, 2, 3, 4, 5]) {
			expect(css).toContain(`.vc-cw-nav-ico.vc-cwc${n}`);
		}
		expect(cw).toContain("(Math.abs(h) % 5) + 1");
	});
});
