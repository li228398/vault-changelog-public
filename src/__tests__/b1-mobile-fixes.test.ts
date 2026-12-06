import * as fs from "fs";
import * as path from "path";

const ROOT = path.join(__dirname, "..");
const explorer = fs
	.readFileSync(path.join(ROOT, "views/changelog-explorer-view.ts"), "utf8")
	.replace(/\r\n/g, "\n");
const byDate = fs.readFileSync(path.join(ROOT, "views/outline-by-date-view.ts"), "utf8");
const css = fs.readFileSync(path.join(ROOT, "styles.css"), "utf8");

describe("B1 · 261202 移动端三项修复", () => {
	it("V-01 按日/搜索模式清空按月虚拟滚动遗留的局部重渲闭包", () => {
		expect(explorer).toContain(
			"this.treeRerender = undefined;\n\t\t\t\t\t\tthis.renderNode(body, tree, 0, dayArg, pathEvents);",
		);
	});

	it("V-02 时间轴异步 DOM 与字数回填完成后才恢复滚动位置", () => {
		expect(byDate).toContain("else await this.renderTree(root, dayEvents);");
		expect(byDate).toContain("private async renderTree(");
		expect(byDate).toContain("await this.renderTimeline(scroll, dayEvents);");
		expect(byDate).toContain("await this.fillSectionWords(dayEvents);");
	});

	it("V-03 指挥中心进入顶部安全区名单", () => {
		expect(css).toMatch(
			/\.vc-calendar-root,\s*\.vc-dashboard,\s*\.vc-ch\s*\{\s*padding-top: var\(--vc-top-safe\) !important;/,
		);
	});
});
