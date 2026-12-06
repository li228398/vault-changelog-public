import * as fs from "fs";
import * as path from "path";
import { isPluginEnabled } from "../core/plugin-links";

const hubSrc = fs.readFileSync(path.join(__dirname, "..", "ui", "hub-overview.ts"), "utf8");
const cwSrc = fs.readFileSync(path.join(__dirname, "..", "views", "card-workspace-view.ts"), "utf8");

describe("VC-R8 口径一致性", () => {
	it("isPluginEnabled 只看活跃实例 plugins[id]（已装未启用算未启用）", () => {
		expect(isPluginEnabled({ plugins: { plugins: { x: {} } } }, "x")).toBe(true);
		expect(isPluginEnabled({ plugins: { manifests: { x: {} }, plugins: {} } }, "x")).toBe(false);
		expect(isPluginEnabled({}, "x")).toBe(false);
		expect(isPluginEnabled(undefined, "x")).toBe(false);
	});

	it("中枢两处 installed 判定统一走 isPluginEnabled，不再直接用 pluginOf 判", () => {
		expect(hubSrc).toContain('import { isPluginEnabled } from "../core/plugin-links"');
		expect((hubSrc.match(/isPluginEnabled\(ctx\.app, HIGHLIGHT_PLUGIN_ID\)/g) ?? []).length).toBe(2);
		expect(hubSrc).not.toContain("!!pluginOf(ctx.app, HIGHLIGHT_PLUGIN_ID)");
	});

	it("卡片工作台也统一走 isPluginEnabled，不再读 manifests 判定", () => {
		expect(cwSrc).toContain("isPluginEnabled,");
		expect(cwSrc).toContain("isPluginEnabled(this.app, r.pluginId)");
		expect(cwSrc).not.toContain("manifests?.[r.pluginId]");
	});

	it("本周变动：缺数据显示 —，展示下沉数据中心（2026-12-01 摘要只留待办+阻塞）", () => {
		// 展开态：数据中心接真实趋势，缺数据传 null 显示 —
		expect(hubSrc).toContain("weekChanged: trendFiles?.[0] ?? null");
		// 收起态摘要已精简为待办+阻塞，本周变动只在数据中心展示，口径同源
		expect(hubSrc).toContain("const parts = [`待办 ${pulse.todoTotal}`];");
		expect(hubSrc).not.toContain("parts.push(`本周变动");
	});
});
