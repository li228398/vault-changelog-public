import * as fs from "fs";
import * as path from "path";
import { buildDataCenter } from "../core/hub-stats";

const hubSrc = fs.readFileSync(path.join(__dirname, "..", "ui", "hub-overview.ts"), "utf8");
const css = fs.readFileSync(path.join(__dirname, "..", "..", "styles.css"), "utf8").replace(/\r\n/g, "\n");

const matrix = { readWithBlock: 45, readNoBlock: 75, unreadWithBlock: 10, unreadNoBlock: 30, total: 160 };

describe("VC-R10 数据中心（整体概况）", () => {
	it("五项整体指标：文件/高亮块/阅读完成率/整理质量/待复习", () => {
		const metrics = buildDataCenter({ matrix, blockTotal: 88, dueReview: 12, weekChanged: 5, cacheMb: 3 });
		expect(metrics.map((m) => m.key)).toEqual(["files", "blocks", "read", "quality", "review"]);
		expect(metrics[0].value).toBe(160);
		expect(metrics[1].value).toBe(88);
		expect(metrics[2].value).toBe(75); // 120 已读 / 160 总
		expect(metrics[3].value).toBe(38); // 45/120
		expect(metrics[4].value).toBe(12);
	});

	it("零数据 / 高亮块未装 → null，UI 显示 — 不伪造 0", () => {
		const metrics = buildDataCenter({ matrix: null, blockTotal: null, dueReview: null, weekChanged: null, cacheMb: null });
		expect(metrics.every((m) => m.value === null)).toBe(true);
	});

	it("UI 接线：数据容器 + 渲染函数调用两次（首屏/异步）", () => {
		expect(hubSrc).toContain('cls: "vc-hub-data"');
		expect((hubSrc.match(/renderDataCenter\(\)/g) ?? []).length).toBe(2); // 首屏 + 异步完成两处调用
		expect(hubSrc).toContain("buildDataCenter({");
		expect(hubSrc).toContain("blockTotal = hl.installed");
	});
});

describe("VC-R10 移动端适配（三中心真正可用）", () => {
	it("数据中心 5 列在正常屏、2 列在 ≤640px；一键动作窄屏 2 列", () => {
		expect(css).toMatch(/\.vc-hub-data-grid\s*\{[^}]*repeat\(5, minmax\(0, 1fr\)\)/);
		const mq640 = css.slice(css.indexOf("@media (max-width: 640px)"));
		expect(mq640).toContain(".vc-hub-data-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }");
		expect(mq640).toContain(".vc-hub-quick-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }");
	});

	it("六类行内按钮在触屏宽高同源（防竖条铁律）", () => {
		const coarse = css.slice(css.indexOf("@media (pointer: coarse)"));
		for (const sel of [".vc-hub-toggle", ".vc-hub-lane-action", ".vc-hub-action-go", ".vc-hub-health-act", ".vc-hub-quick-btn", ".vc-hub-tool"]) {
			expect(coarse).toContain(sel);
		}
		expect(coarse).toMatch(/\.vc-hub-toggle[^}]*width: 32px[^}]*height: 32px/);
		expect(coarse).toMatch(/\.vc-hub-quick-btn[^}]*min-height: 40px[^}]*width: auto/);
	});

	it("JS 不内联按钮尺寸（尺寸只在 CSS）", () => {
		expect(hubSrc).not.toMatch(/\.style\.(width|height|fontSize|padding)/);
	});
});
