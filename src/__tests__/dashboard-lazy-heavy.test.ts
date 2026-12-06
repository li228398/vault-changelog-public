import * as fs from "fs";
import * as path from "path";

/**
 * VC-R0-B 护栏（2026-11-26）：首屏不再跑全库 stat / O(n²) 比对；重复扫描默认手动；monthCache 随刷新失效。
 */
const viewSrc = fs.readFileSync(
	path.join(__dirname, "..", "views", "changelog-dashboard-view.ts"),
	"utf8",
);
const settingsSrc = fs.readFileSync(path.join(__dirname, "..", "settings.ts"), "utf8");

describe("VC-R0-B 首屏减负", () => {
	it("四处重卡改为点按后才取数", () => {
		const lazyCalls = viewSrc.match(/this\.lazyHeavyCard\(/g) ?? [];
		expect(lazyCalls.length).toBeGreaterThanOrEqual(4);
		expect(viewSrc).toContain("private lazyHeavyCard(");
		expect(viewSrc).not.toContain("void this.buildYearGrowthCard(src).then");
		expect(viewSrc).not.toContain("const hc = await this.hotColdPromise;");
	});

	it("今日面板的全库 stat 只在点按回调里出现一次", () => {
		const staleCalls = viewSrc.match(/await this\.getStaleCached\(60\)/g) ?? [];
		expect(staleCalls.length).toBe(1);
		expect(viewSrc).toContain("加载沉睡提醒");
	});

	it("冷热数据由 ensureHotCold 按需创建", () => {
		expect(viewSrc).toContain("private ensureHotCold(");
		expect(viewSrc).toContain("this.hotColdPromise = gatherHotColdData");
	});

	it("monthCache 键包含 refreshSignal，刷新后不再吃旧数据", () => {
		expect(viewSrc).toContain("`${m}|${this.plugin.store.getState().refreshSignal}`");
	});

	it("重复扫描默认手动，设置可开启自动", () => {
		expect(settingsSrc).toContain("dupAutoScan: boolean;");
		expect(settingsSrc).toContain("dupAutoScan: false,");
		expect(settingsSrc).toContain('setName("重复文件卡自动扫描")');
		expect(viewSrc).toContain("if (!this.plugin.settings.dupAutoScan)");
		expect(viewSrc).toContain('startBtn.textContent = "开始检测"');
	});
});
