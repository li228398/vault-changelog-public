import * as fs from "fs";
import * as path from "path";

const cwSrc = fs.readFileSync(path.join(__dirname, "..", "views", "card-workspace-view.ts"), "utf8");
const stgSrc = fs.readFileSync(path.join(__dirname, "..", "views", "staging-view.ts"), "utf8");
const css = fs.readFileSync(path.join(__dirname, "..", "..", "styles.css"), "utf8");

describe("VC-R7 未安装态与空态动作", () => {
	it("卡片工作台三插件联动：星标/收藏/路标都绑定 pluginId，未安装显示去安装并跳社区市场", () => {
		expect(cwSrc).toContain('pluginId: HIGHLIGHT_PLUGIN_ID');
		expect((cwSrc.match(/pluginId: OUTLINE_PLUGIN_ID/g) ?? []).length).toBe(2);
		expect(cwSrc).toContain("isPluginEnabled(this.app, r.pluginId)");
		expect(cwSrc).toContain('!installed ? "去安装"');
		expect(cwSrc).toContain('openTabById?.("community-plugins")');
		expect(cwSrc).toContain("void this.applyPluginLink(r.kind)");
	});

	it("暂存区筛选空态给清除筛选/搜索按钮，清 query + filter 后原地重渲染", () => {
		expect(stgSrc).toContain('cls: "vc-stg-filter-reset", text: "清除筛选 / 搜索"');
		expect(stgSrc).toContain('this.query = "";');
		expect(stgSrc).toContain('this.filter = "all";');
		expect(stgSrc).toContain("this.renderListInner();");
		expect(stgSrc).toContain('.vc-stg-chip');
	});

	it("CSS 样式齐备且主题变量合规", () => {
		expect(css).toMatch(/\.vc-cw-nav-count\.is-unavailable\s*\{[^}]*color:\s*var\(--text-warning\)/);
		expect(css).toMatch(/\.vc-stg-filter-reset\s*\{[^}]*\}/);
		const btn = css.match(/\.vc-stg-filter-reset\s*\{[^}]*\}/)?.[0] ?? "";
		expect(btn).toContain("var(--interactive-accent)");
		expect(btn).toContain("var(--text-on-accent)");
	});
});
